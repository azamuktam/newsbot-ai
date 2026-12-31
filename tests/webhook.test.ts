import { describe, it, expect, vi, beforeEach } from "vitest";

const store = new Map<string, Record<string, any>>();
const ddbSend = vi.fn(async (cmd: any) => {
  const input = cmd.input;
  const type = cmd.constructor?.name ?? "";
  if (type === "PutCommand") {
    const id = input.Item.id;
    if (store.has(id)) {
      throw Object.assign(new Error("exists"), { name: "ConditionalCheckFailedException" });
    }
    store.set(id, { ...input.Item });
    return {};
  }
  if (type === "GetCommand") {
    return { Item: store.get(input.Key.id) };
  }
  if (type === "UpdateCommand") {
    const id = input.Key.id;
    const item = store.get(id) ?? { id };
    if (String(input.UpdateExpression).includes("completedAt")) {
      item.completedAt = input.ExpressionAttributeValues[":now"];
    } else if (String(input.UpdateExpression).includes("claimedAt")) {
      item.claimedAt = input.ExpressionAttributeValues[":now"];
    }
    store.set(id, item);
    return {};
  }
  if (type === "DeleteCommand") {
    store.delete(input.Key.id);
    return {};
  }
  return {};
});

vi.mock("../src/db/client.js", () => ({ ddb: { send: (cmd: unknown) => ddbSend(cmd) } }));
vi.mock("../src/admin/config.js", () => ({
  loadAdminConfig: () => ({
    newsTable: "NewsbotData",
    stateTable: "NewsbotState",
    channelId: "@acta_world_news",
    webhookSecret: "secret",
    adminChatIds: [100],
    deepseekApiUrl: "https://api.deepseek.com/anthropic",
    model: "deepseek-flash",
  }),
  getAdminBotToken: vi.fn().mockResolvedValue("bot-token"),
}));
vi.mock("../src/admin/telegram.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/admin/telegram.js")>()),
  sendMessage: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/admin/memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/admin/memory.js")>()),
  getMemories: vi.fn().mockResolvedValue({ id: "memories:100", items: {}, updatedAt: "" }),
  rememberPreference: vi.fn(),
  forgetPreference: vi.fn().mockResolvedValue(false),
}));
vi.mock("../src/admin/agent.js", () => ({ runAgent: vi.fn().mockResolvedValue("agent reply") }));
vi.mock("../src/admin/db.js", () => ({
  setArticleDecision: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/poster/poster.js", () => ({
  loadPosterConfig: vi.fn().mockReturnValue({}),
  postConfirmedArticle: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/telegram/send.js", () => ({
  answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
  removeKeyboard: vi.fn().mockResolvedValue(undefined),
}));

import { handler } from "../src/admin/webhook.js";
import { sendMessage } from "../src/admin/telegram.js";
import { removeKeyboard } from "../src/telegram/send.js";
import { setArticleDecision } from "../src/admin/db.js";
import { postConfirmedArticle } from "../src/poster/poster.js";

const event = (body: unknown) => ({
  body: JSON.stringify(body),
  headers: { "x-telegram-bot-api-secret-token": "secret" },
});

describe("webhook dedupe and authorization", () => {
  beforeEach(() => {
    store.clear();
    vi.clearAllMocks();
    vi.mocked(sendMessage).mockResolvedValue(undefined);
    vi.mocked(postConfirmedArticle).mockResolvedValue(undefined);
  });

  it("persists completion and ignores replays even after the stale window", async () => {
    const update = {
      update_id: 1,
      message: { message_id: 1, chat: { id: 100, type: "private" }, from: { id: 100 }, date: 1, text: "/memories" },
    };
    await handler(event(update));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(store.get("tg_update:1")?.completedAt).toBeTruthy();

    // Simulate a replay arriving more than the 2-minute stale window later.
    store.get("tg_update:1")!.claimedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    await handler(event(update));
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("reclaims an expired in-progress claim without completion", async () => {
    store.set("tg_update:2", {
      id: "tg_update:2",
      claimedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    });
    await handler(
      event({
        update_id: 2,
        message: { message_id: 1, chat: { id: 100, type: "private" }, from: { id: 100 }, date: 1, text: "/memories" },
      }),
    );
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(store.get("tg_update:2")?.completedAt).toBeTruthy();
  });

  it("rejects group-chat messages from unauthorized members", async () => {
    await handler(
      event({
        update_id: 3,
        message: { message_id: 1, chat: { id: 100, type: "group" }, from: { id: 999 }, date: 1, text: "/memories" },
      }),
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("keeps posting approved articles when keyboard cleanup fails", async () => {
    vi.mocked(removeKeyboard).mockRejectedValue(new Error("keyboard edit failed"));
    await handler(
      event({
        update_id: 4,
        callback_query: {
          id: "cb1",
          from: { id: 100 },
          data: "confirm:aaaaaaaaaaaa",
          message: { message_id: 5, chat: { id: 100, type: "private" }, date: 1 },
        },
      }),
    );
    expect(setArticleDecision).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", "approved");
    expect(postConfirmedArticle).toHaveBeenCalledWith(expect.anything(), "aaaaaaaaaaaa");
  });
});
