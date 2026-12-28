import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "./db/client.js";
import { rfc3339 } from "./utils/time.js";

const INDEX_NAME = "PostedPublishedAtIndex";
export const STALE_POSTING_MS = 10 * 60 * 1000;
export const STALE_SCORING_MS = 10 * 60 * 1000;

export interface ReconcileResult {
  stalePosting: string[];
  staleScoring: string[];
}

export async function reconcileStaleClaims(
  newsTable: string,
  now: Date = new Date(),
): Promise<ReconcileResult> {
  const postingCutoff = rfc3339(new Date(now.getTime() - STALE_POSTING_MS));
  const scoringCutoff = rfc3339(new Date(now.getTime() - STALE_SCORING_MS));
  const nowStr = rfc3339(now);
  const stalePosting: string[] = [];
  const staleScoring: string[] = [];

  // 1. stuck "posting" claims: posted = posting (small partition in the GSI)
  let startKey: Record<string, unknown> | undefined;
  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: newsTable,
        IndexName: INDEX_NAME,
        KeyConditionExpression: "posted = :p",
        ExpressionAttributeValues: { ":p": "posting" },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of out.Items ?? []) {
      const slug = item.slug as string;
      const updatedAt = (item.updatedAt as string | undefined) ?? "";
      if (updatedAt >= postingCutoff) continue;
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: newsTable,
            Key: { slug },
            UpdateExpression:
              "SET posted = :failed, lastError = :e, lastErrorAt = :u, updatedAt = :u",
            ConditionExpression: "posted = :posting AND updatedAt = :old",
            ExpressionAttributeValues: {
              ":failed": "failed",
              ":posting": "posting",
              ":old": updatedAt,
              ":e": "reconciler: stale posting claim (check channel before retrying)",
              ":u": nowStr,
            },
          }),
        );
        stalePosting.push(slug);
      } catch (err) {
        if (!(err instanceof Error && err.name === "ConditionalCheckFailedException")) throw err;
      }
    }
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);

  // 2. stuck "scoring" claims: posted = draft, status = scoring, old updatedAt
  startKey = undefined;
  let pages = 0;
  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: newsTable,
        IndexName: INDEX_NAME,
        KeyConditionExpression: "posted = :p",
        FilterExpression: "#st = :scoring AND updatedAt < :cutoff",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":p": "draft",
          ":scoring": "scoring",
          ":cutoff": scoringCutoff,
        },
        ExclusiveStartKey: startKey,
      }),
    );
    for (const item of out.Items ?? []) {
      const slug = item.slug as string;
      const updatedAt = (item.updatedAt as string | undefined) ?? "";
      try {
        await ddb.send(
          new UpdateCommand({
            TableName: newsTable,
            Key: { slug },
            UpdateExpression: "SET #st = :draft, lastError = :e, lastErrorAt = :u, updatedAt = :u",
            ConditionExpression: "#st = :scoring AND updatedAt = :old",
            ExpressionAttributeNames: { "#st": "status" },
            ExpressionAttributeValues: {
              ":draft": "draft",
              ":scoring": "scoring",
              ":old": updatedAt,
              ":e": "reconciler: stale scoring claim reset to draft",
              ":u": nowStr,
            },
          }),
        );
        staleScoring.push(slug);
      } catch (err) {
        if (!(err instanceof Error && err.name === "ConditionalCheckFailedException")) throw err;
      }
    }
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    pages++;
  } while (startKey && pages < 10);

  return { stalePosting, staleScoring };
}

export async function reconcilerHandler(): Promise<ReconcileResult> {
  const newsTable = process.env.NEWS_TABLE ?? "NewsbotData";
  const result = await reconcileStaleClaims(newsTable);
  console.log(
    `Reconciler: stale posting ${result.stalePosting.length}, stale scoring ${result.staleScoring.length}`,
  );
  if (result.stalePosting.length > 0 || result.staleScoring.length > 0) {
    const { getSecret } = await import("./secrets.js");
    const { sendTelegramMessage } = await import("./telegram/send.js");
    try {
      const token = await getSecret("/newsbot/admin-bot-token", "ADMIN_BOT_TOKEN");
      const chatId = await getSecret("/newsbot/chat-id", "CHAT_ID");
      const lines = [
        "⚠️ <b>Reconciler</b>",
        ...(result.stalePosting.length
          ? [`Marked stuck <b>posting</b> as failed (check channel): ${result.stalePosting.join(", ")}`]
          : []),
        ...(result.staleScoring.length
          ? [`Reset stuck <b>scoring</b> to draft: ${result.staleScoring.join(", ")}`]
          : []),
      ];
      await sendTelegramMessage(token, chatId, lines.join("\n"));
    } catch (err) {
      console.warn("Reconciler notification failed:", err);
    }
  }
  return result;
}
