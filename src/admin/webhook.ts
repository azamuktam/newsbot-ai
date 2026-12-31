import { timingSafeEqual } from "node:crypto";
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { runAgent } from "./agent.js";
import { setArticleDecision } from "./db.js";
import { forgetPreference, formatMemories, getMemories, parseMemoryCommand, rememberPreference } from "./memory.js";
import { getAdminBotToken, loadAdminConfig } from "./config.js";
import { sendMessage, type TelegramUpdate } from "./telegram.js";
import { escapeHtml } from "../utils/html.js";
import { answerCallbackQuery, removeKeyboard } from "../telegram/send.js";
import { loadPosterConfig, postConfirmedArticle } from "../poster/poster.js";
import { ddb } from "../db/client.js";

export interface WebhookEvent {
  body?: string | null;
  headers: Record<string, string | undefined>;
}

const OK = { statusCode: 200 };
const UNAUTHORIZED = { statusCode: 401 };
const UPDATE_TTL_SECONDS = 60 * 60 * 24;
const STALE_UPDATE_CLAIM_MS = 2 * 60 * 1000;
export const ADMIN_INVOCATION_BUDGET_MS = 26_000;

export const handler = async (event: WebhookEvent): Promise<{ statusCode: number }> => {
  const deadline = Date.now() + ADMIN_INVOCATION_BUDGET_MS;
  const cfg = loadAdminConfig();

  const headers = Object.fromEntries(
    Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const secret = headers["x-telegram-bot-api-secret-token"];
  if (!secret || !safeEqual(secret, cfg.webhookSecret)) {
    console.warn("Rejected webhook: bad or missing secret token");
    return UNAUTHORIZED;
  }

  let update: TelegramUpdate;
  try {
    update = JSON.parse(event.body ?? "{}") as TelegramUpdate;
  } catch {
    console.warn("Rejected webhook: invalid JSON body");
    return OK;
  }

  if (typeof update.update_id === "number" && !(await claimUpdate(cfg.stateTable, update.update_id))) {
    console.log(`Duplicate or completed update ${update.update_id}, ignoring`);
    return OK;
  }

  try {
    await processUpdate(update, cfg, deadline);
    if (typeof update.update_id === "number") {
      await completeUpdate(cfg.stateTable, update.update_id).catch((err) =>
        console.warn(`Failed to mark update ${update.update_id} completed:`, err),
      );
    }
    return OK;
  } catch (err) {
    if (typeof update.update_id === "number") {
      await releaseUpdate(cfg.stateTable, update.update_id).catch(() => {});
    }
    throw err;
  }
};

async function processUpdate(
  update: TelegramUpdate,
  cfg: ReturnType<typeof loadAdminConfig>,
  deadline: number,
): Promise<void> {
  if (update.callback_query) {
    await handleCallbackQuery(update, cfg.adminChatIds, cfg.newsTable, cfg);
    return;
  }

  const message = update.message;
  const text = message?.text?.trim();
  const chatId = message?.chat?.id;
  if (!message || !text || typeof chatId !== "number") return;

  if (!isAuthorizedActor(cfg.adminChatIds, chatId, message.chat.type, message.from?.id)) {
    console.warn(`Ignored message from unauthorized chat/sender ${chatId}/${message.from?.id}`);
    return;
  }

  const token = await getAdminBotToken();

  const memoryCmd = parseMemoryCommand(text);
  if (memoryCmd) {
    const reply = await handleMemoryCommand(cfg.stateTable, chatId, memoryCmd);
    await sendMessage(token, chatId, reply, deadline - Date.now());
    return;
  }

  try {
    const reply = await runAgent({ chatId, text, deadline });
    await sendMessage(token, chatId, reply, deadline - Date.now());
  } catch (err) {
    console.error("Admin agent failed:", err);
    await sendMessage(token, chatId, "Something went wrong handling that request.", deadline - Date.now()).catch(
      () => {},
    );
  }
}

/**
 * Allowlisted chats are trusted only for authorized senders. Private chats
 * work with the chat/user id; group/channel actions additionally require the
 * sender (message.from.id / callback_query.from.id) to be allowlisted.
 */
export function isAuthorizedActor(
  adminIds: number[],
  chatId: number | undefined,
  chatType: string | undefined,
  fromId: number | undefined,
): boolean {
  if (typeof chatId !== "number" || !adminIds.includes(chatId)) return false;
  if (chatType === "private" || chatType === undefined) {
    return fromId === undefined || adminIds.includes(fromId);
  }
  return typeof fromId === "number" && adminIds.includes(fromId);
}

async function handleMemoryCommand(
  stateTable: string,
  chatId: number,
  cmd: ReturnType<typeof parseMemoryCommand>,
): Promise<string> {
  if (!cmd) return "";
  if (cmd.action === "error") return cmd.message;
  try {
    if (cmd.action === "list") {
      const memories = await getMemories(stateTable, chatId);
      return `<b>Memories</b>\n${escapeHtml(formatMemories(memories))}`;
    }
    if (cmd.action === "remember") {
      await rememberPreference(stateTable, chatId, cmd.key, cmd.value);
      return `Saved memory <code>${escapeHtml(cmd.key)}</code> = ${escapeHtml(cmd.value)}`;
    }
    const removed = await forgetPreference(stateTable, chatId, cmd.key);
    return removed
      ? `Forgot <code>${escapeHtml(cmd.key)}</code>`
      : `No memory named <code>${escapeHtml(cmd.key)}</code>`;
  } catch (err) {
    return `Memory error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

async function completeUpdate(stateTable: string, updateId: number): Promise<void> {
  const now = new Date();
  await ddb.send(
    new UpdateCommand({
      TableName: stateTable,
      Key: { id: `tg_update:${updateId}` },
      UpdateExpression: "SET completedAt = :now, expirationTime = :exp",
      ConditionExpression: "attribute_exists(id)",
      ExpressionAttributeValues: {
        ":now": now.toISOString(),
        ":exp": Math.floor(now.getTime() / 1000) + UPDATE_TTL_SECONDS,
      },
    }),
  );
}

async function releaseUpdate(stateTable: string, updateId: number): Promise<void> {
  await ddb.send(new DeleteCommand({ TableName: stateTable, Key: { id: `tg_update:${updateId}` } }));
}

export function isStaleClaim(claimedAt: string | undefined, nowMs: number, staleMs = STALE_UPDATE_CLAIM_MS): boolean {
  if (!claimedAt) return false;
  const t = Date.parse(claimedAt);
  return Number.isFinite(t) && nowMs - t > staleMs;
}

async function claimUpdate(stateTable: string, updateId: number): Promise<boolean> {
  const now = new Date();
  try {
    await ddb.send(
      new PutCommand({
        TableName: stateTable,
        Item: {
          id: `tg_update:${updateId}`,
          claimedAt: now.toISOString(),
          createdAt: now.toISOString(),
          expirationTime: Math.floor(now.getTime() / 1000) + UPDATE_TTL_SECONDS,
        },
        ConditionExpression: "attribute_not_exists(id)",
      }),
    );
    return true;
  } catch (err) {
    if (!(err instanceof Error) || err.name !== "ConditionalCheckFailedException") {
      console.warn("Update dedupe write failed, processing anyway:", err);
      return true;
    }
  }

  // A duplicate arrived. Completed updates stay completed; only expired
  // in-progress claims may be reclaimed after a crash.
  const existing = await ddb.send(new GetCommand({ TableName: stateTable, Key: { id: `tg_update:${updateId}` } }));
  const item = existing.Item as { claimedAt?: string; createdAt?: string; completedAt?: string } | undefined;
  if (item?.completedAt) return false;
  const claimedAt = item?.claimedAt ?? item?.createdAt;
  if (!isStaleClaim(claimedAt, now.getTime())) return false;
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: stateTable,
        Key: { id: `tg_update:${updateId}` },
        UpdateExpression: "SET claimedAt = :now, expirationTime = :exp",
        ConditionExpression:
          "attribute_not_exists(completedAt) AND ((attribute_exists(claimedAt) AND claimedAt = :old) OR (attribute_not_exists(claimedAt) AND createdAt = :old))",
        ExpressionAttributeValues: {
          ":now": now.toISOString(),
          ":old": claimedAt,
          ":exp": Math.floor(now.getTime() / 1000) + UPDATE_TTL_SECONDS,
        },
      }),
    );
    console.log(`Reclaimed stale update ${updateId} from ${claimedAt}`);
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

async function handleCallbackQuery(
  update: TelegramUpdate,
  adminChatIds: number[],
  newsTable: string,
  _adminCfg: ReturnType<typeof loadAdminConfig>,
): Promise<void> {
  const query = update.callback_query;
  if (!query) return;
  const chatId = query.message?.chat?.id;
  const chatType = query.message?.chat?.type;
  if (!isAuthorizedActor(adminChatIds, chatId, chatType, query.from?.id)) {
    console.warn(`Ignored callback from unauthorized chat/sender ${chatId}/${query.from?.id}`);
    return;
  }

  const token = await getAdminBotToken();
  const data = query.data ?? "";
  const sep = data.indexOf(":");
  const action = sep > 0 ? data.slice(0, sep) : "";
  const slug = sep > 0 ? data.slice(sep + 1) : "";

  if ((action !== "confirm" && action !== "reject") || !/^[0-9a-f]{12}$/.test(slug)) {
    await answerCallbackQuery(token, query.id, "Unknown action").catch(() => {});
    return;
  }

  try {
    await setArticleDecision(newsTable, slug, action === "confirm" ? "approved" : "rejected");
  } catch (err) {
    console.error(`Callback ${action}:${slug} status update failed:`, err);
    const message =
      err instanceof Error && err.name === "ConditionalCheckFailedException"
        ? "Already handled or no longer pending"
        : "Failed to update article";
    await answerCallbackQuery(token, query.id, message).catch(() => {});
    return;
  }

  // Keyboard cleanup is best-effort: the decision is already persisted, and a
  // stranded approved draft is recoverable via publishQueuedAt.
  if (query.message) {
    await removeKeyboard(token, query.message.chat.id, query.message.message_id).catch((err) =>
      console.warn(`Keyboard cleanup failed for ${slug}:`, err),
    );
  }

  if (action === "reject") {
    await answerCallbackQuery(token, query.id, `❌ Rejected ${slug}`).catch(() => {});
  } else {
    await answerCallbackQuery(token, query.id, `✅ Confirmed ${slug}`).catch(() => {});
    try {
      const posterCfg = loadPosterConfig();
      await postConfirmedArticle(posterCfg, slug);
    } catch (err) {
      console.error(`Failed to post confirmed article ${slug}:`, err);
    }
  }
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
