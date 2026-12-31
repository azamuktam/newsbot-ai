import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "./db/client.js";
import { rfc3339 } from "./utils/time.js";
import type { Article } from "./types.js";
import { parseEmbedding } from "./dedup/dedup.js";
import { createPool, ensureSchema, upsertVectors } from "./rag/pgvector.js";
import { markArticleSearchIndexed, markArticleSearchIndexError } from "./db/workflow.js";

const DEFAULT_INDEX_NAME = "PostedPublishedAtIndex";
export const STALE_POSTING_MS = 10 * 60 * 1000;
export const STALE_SCORING_MS = 10 * 60 * 1000;

export interface ReconcileResult {
  stalePosting: string[];
  staleScoring: string[];
  pendingApprovals: string[];
  indexed: string[];
}

export async function reconcileStaleClaims(
  newsTable: string,
  now: Date = new Date(),
  indexName = process.env.POSTED_PUBLISHED_AT_INDEX ?? DEFAULT_INDEX_NAME,
): Promise<{ stalePosting: string[]; staleScoring: string[] }> {
  const postingCutoff = rfc3339(new Date(now.getTime() - STALE_POSTING_MS));
  const scoringCutoff = rfc3339(new Date(now.getTime() - STALE_SCORING_MS));
  const nowStr = rfc3339(now);
  const stalePosting: string[] = [];
  const staleScoring: string[] = [];

  // 1. stuck "posting" claims: delivery may already have succeeded, so mark
  // them uncertain (never failed/resend blindly).
  let startKey: Record<string, unknown> | undefined;
  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: newsTable,
        IndexName: indexName,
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
              "SET posted = :uncertain, lastError = :e, lastErrorAt = :u, updatedAt = :u",
            ConditionExpression: "posted = :posting AND updatedAt = :old",
            ExpressionAttributeValues: {
              ":uncertain": "uncertain",
              ":posting": "posting",
              ":old": updatedAt,
              ":e": "reconciler: stale posting claim; delivery uncertain, check the channel before resending",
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
        IndexName: indexName,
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

/**
 * Approved articles whose publish job was persisted but never completed
 * (e.g. the webhook crashed after the decision write) are retried here.
 */
export async function reconcilePendingApprovals(
  newsTable: string,
  limit = 3,
  indexName = process.env.POSTED_PUBLISHED_AT_INDEX ?? DEFAULT_INDEX_NAME,
): Promise<string[]> {
  const { loadPosterConfig, postConfirmedArticle } = await import("./poster/poster.js");
  const articles: Article[] = [];
  let startKey: Record<string, unknown> | undefined;
  let pages = 0;
  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: newsTable,
        IndexName: indexName,
        KeyConditionExpression: "posted = :p",
        FilterExpression:
          "#st = :confirmed AND approval = :approved AND attribute_exists(publishQueuedAt)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":p": "draft", ":confirmed": "confirmed", ":approved": "approved" },
        ExclusiveStartKey: startKey,
      }),
    );
    articles.push(...((out.Items ?? []) as Article[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    pages++;
  } while (startKey && pages < 5 && articles.length < limit);

  const processed: string[] = [];
  if (articles.length === 0) return processed;
  const cfg = loadPosterConfig();
  for (const article of articles.slice(0, limit)) {
    try {
      await postConfirmedArticle(cfg, article.slug);
      processed.push(article.slug);
    } catch (err) {
      console.warn(`Reconciler: failed to post queued approval ${article.slug}:`, err);
    }
  }
  return processed;
}

/**
 * Retry pgvector indexing for posted/confirmed articles that are missing the
 * searchIndexedAt marker (including failures from the poster path). Runs
 * ensureSchema so a fresh Aurora database is migrated before indexing.
 */
export async function reconcileSearchIndex(
  newsTable: string,
  limit = 5,
  indexName = process.env.POSTED_PUBLISHED_AT_INDEX ?? DEFAULT_INDEX_NAME,
): Promise<string[]> {
  const articles: Article[] = [];
  let startKey: Record<string, unknown> | undefined;
  let pages = 0;
  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: newsTable,
        IndexName: indexName,
        KeyConditionExpression: "posted = :p",
        FilterExpression: "#st = :confirmed AND attribute_not_exists(searchIndexedAt)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: { ":p": "posted", ":confirmed": "confirmed" },
        ScanIndexForward: false,
        ExclusiveStartKey: startKey,
      }),
    );
    articles.push(...((out.Items ?? []) as Article[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    pages++;
  } while (startKey && pages < 5 && articles.length < limit);

  const indexed: string[] = [];
  if (articles.length === 0) return indexed;
  const pool = createPool();
  try {
    await ensureSchema(pool);
    for (const article of articles.slice(0, limit)) {
      const vector = parseEmbedding(article.embedding ?? "");
      if (!vector) {
        await markArticleSearchIndexError(newsTable, article.slug, "invalid or missing embedding").catch(() => {});
        continue;
      }
      try {
        await upsertVectors(pool, [
          {
            slug: article.slug,
            category: article.category ?? "world",
            status: "confirmed",
            publishedAt: article.publishedAt,
            title: article.headline ?? article.title,
            description: article.description ?? null,
            link: article.link,
            embedding: vector,
          },
        ]);
        await markArticleSearchIndexed(newsTable, article.slug);
        indexed.push(article.slug);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`Reconciler: failed to index ${article.slug}: ${message}`);
        await markArticleSearchIndexError(newsTable, article.slug, message).catch(() => {});
      }
    }
  } finally {
    await pool.end().catch(() => {});
  }
  return indexed;
}

export async function reconcilerHandler(): Promise<ReconcileResult> {
  const newsTable = process.env.NEWS_TABLE ?? "NewsbotData";
  const indexName = process.env.POSTED_PUBLISHED_AT_INDEX ?? DEFAULT_INDEX_NAME;
  const stale = await reconcileStaleClaims(newsTable, new Date(), indexName);
  const pendingApprovals = await reconcilePendingApprovals(newsTable, 3, indexName).catch((err) => {
    console.warn("Reconciler: pending approval recovery failed:", err);
    return [] as string[];
  });
  const indexed = await reconcileSearchIndex(newsTable, 5, indexName).catch((err) => {
    console.warn("Reconciler: search index recovery failed:", err);
    return [] as string[];
  });
  const result: ReconcileResult = {
    stalePosting: stale.stalePosting,
    staleScoring: stale.staleScoring,
    pendingApprovals,
    indexed,
  };
  console.log(
    `Reconciler: stale posting ${result.stalePosting.length}, stale scoring ${result.staleScoring.length}, ` +
      `pending approvals ${result.pendingApprovals.length}, indexed ${result.indexed.length}`,
  );
  if (
    result.stalePosting.length > 0 ||
    result.staleScoring.length > 0 ||
    result.pendingApprovals.length > 0
  ) {
    const { getSecret } = await import("./secrets.js");
    const { sendTelegramMessage } = await import("./telegram/send.js");
    try {
      const token = await getSecret("/newsbot/admin-bot-token", "ADMIN_BOT_TOKEN");
      const chatId = await getSecret("/newsbot/chat-id", "CHAT_ID");
      const lines = [
        "⚠️ <b>Reconciler</b>",
        ...(result.stalePosting.length
          ? [`Marked stuck <b>posting</b> as <b>uncertain</b> (check channel before resending): ${result.stalePosting.join(", ")}`]
          : []),
        ...(result.staleScoring.length
          ? [`Reset stuck <b>scoring</b> to draft: ${result.staleScoring.join(", ")}`]
          : []),
        ...(result.pendingApprovals.length
          ? [`Retried queued approvals: ${result.pendingApprovals.join(", ")}`]
          : []),
      ];
      await sendTelegramMessage(token, chatId, lines.join("\n"));
    } catch (err) {
      console.warn("Reconciler notification failed:", err);
    }
  }
  return result;
}
