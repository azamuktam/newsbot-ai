import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "./client.js";
import type { Article } from "../types.js";
import { rfc3339 } from "../utils/time.js";

export {
  claimDraftForScoring,
  markScoreFailed,
  updateScoreAndDescription,
  type ScoreMeta,
} from "./workflow.js";

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;
const FAILED_RETRY_MS = 60 * 60 * 1000;

export async function getUnscoredDrafts(
  tableName: string,
  indexName: string,
  category: string,
  limit: number,
): Promise<Article[]> {
  const since = rfc3339(new Date(Date.now() - RECENT_WINDOW_MS));
  const retryFailedAfter = rfc3339(new Date(Date.now() - FAILED_RETRY_MS));

  const items: Article[] = [];
  let startKey: Record<string, unknown> | undefined;
  const maxPages = 10;

  for (let page = 0; page < maxPages && items.length < limit; page++) {
    const out = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: "posted = :p AND publishedAt >= :since",
        FilterExpression:
          "#cat = :c AND #st = :s AND (attribute_not_exists(lastErrorAt) OR lastErrorAt < :retryAfter)",
        ExpressionAttributeNames: { "#cat": "category", "#st": "status" },
        ExpressionAttributeValues: {
          ":p": "draft",
          ":since": since,
          ":c": category,
          ":s": "draft",
          ":retryAfter": retryFailedAfter,
        },
        // Oldest drafts first so sustained intake cannot starve older items.
        ScanIndexForward: true,
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((out.Items ?? []) as Article[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!startKey) break;
  }

  return items.slice(0, limit);
}

export interface PostedArticle {
  slug: string;
  title?: string;
  headline?: string;
  summary?: string;
  embedding?: string;
  category?: string;
  publishedAt?: string;
  link?: string;
  messageId?: number;
}

const POSTED_WINDOW_MS = 24 * 60 * 60 * 1000;
// A recently-posted article can have an older source date (e.g. approved the
// next day), so query a wider GSI range by publishedAt and filter on the
// actual delivery time (postedAt, falling back to publishedAt for legacy rows).
const PUBLISHED_LOOKBACK_MS = 72 * 60 * 60 * 1000;

export async function getPostedRecentArticles(
  tableName: string,
  category: string,
  windowMs = POSTED_WINDOW_MS,
  indexName = process.env.POSTED_PUBLISHED_AT_INDEX ?? "PostedPublishedAtIndex",
  now: Date = new Date(),
): Promise<PostedArticle[]> {
  const since = rfc3339(new Date(now.getTime() - Math.max(PUBLISHED_LOOKBACK_MS, windowMs)));
  const cutoff = now.getTime() - windowMs;
  const items: PostedArticle[] = [];
  let startKey: Record<string, unknown> | undefined;

  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: "posted = :p AND publishedAt >= :since",
        FilterExpression: "#cat = :c AND #st = :s",
        ExpressionAttributeNames: { "#cat": "category", "#st": "status" },
        ExpressionAttributeValues: {
          ":p": "posted",
          ":since": since,
          ":c": category,
          ":s": "confirmed",
        },
        ScanIndexForward: false,
        ExclusiveStartKey: startKey,
      }),
    );

    for (const raw of (out.Items ?? []) as (PostedArticle & { postedAt?: string })[]) {
      const deliveredAt = raw.postedAt ?? raw.publishedAt;
      const deliveredMs = deliveredAt ? Date.parse(deliveredAt) : NaN;
      if (!Number.isFinite(deliveredMs) || deliveredMs >= cutoff) items.push(raw);
    }
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);

  return items;
}
