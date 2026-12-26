import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "./client.js";
import type { Article } from "../types.js";
import { rfc3339 } from "../utils/time.js";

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
        ScanIndexForward: false,
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((out.Items ?? []) as Article[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!startKey) break;
  }

  return items.slice(0, limit);
}

export async function claimDraftForScoring(tableName: string, slug: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { slug },
        UpdateExpression: "SET #st = :scoring, updatedAt = :u",
        ConditionExpression: "#st = :draft AND posted = :draft",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":scoring": "scoring",
          ":draft": "draft",
          ":u": rfc3339(),
        },
      }),
    );
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

export interface ScoreMeta {
  model: string;
  promptHash: string;
}

export async function updateScoreAndDescription(
  tableName: string,
  slug: string,
  content: string,
  score: number,
  meta?: ScoreMeta,
): Promise<void> {
  const now = rfc3339();
  const names: Record<string, string> = { "#st": "status" };
  const values: Record<string, unknown> = {
    ":sc": score,
    ":d": content,
    ":st": "scored",
    ":u": now,
  };
  let update = "SET score = :sc, description = :d, #st = :st, updatedAt = :u";

  if (meta) {
    update += ", scoreModel = :m, scorePromptHash = :ph, scoredAt = :u";
    values[":m"] = meta.model;
    values[":ph"] = meta.promptHash;
  }

  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: update,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
}

export async function markScoreFailed(
  tableName: string,
  slug: string,
  error: string,
  maxErrorChars = 500,
): Promise<void> {
  const now = rfc3339();
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression:
        "SET lastError = :e, lastErrorAt = :t, scoreAttempts = if_not_exists(scoreAttempts, :zero) + :one, #st = :draft, updatedAt = :u",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":e": error.slice(0, maxErrorChars),
        ":t": now,
        ":zero": 0,
        ":one": 1,
        ":draft": "draft",
        ":u": now,
      },
    }),
  );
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
}

const POSTED_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function getPostedRecentArticles(
  tableName: string,
  category: string,
  windowMs = POSTED_WINDOW_MS,
): Promise<PostedArticle[]> {
  const since = rfc3339(new Date(Date.now() - windowMs));
  const items: PostedArticle[] = [];
  let startKey: Record<string, unknown> | undefined;

  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: "PostedPublishedAtIndex",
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

    items.push(...((out.Items ?? []) as PostedArticle[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);

  return items;
}
