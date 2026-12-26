import { GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db/client.js";
import type { Article, ArticleStatus, ChannelState } from "../types.js";
import { rfc3339 } from "../utils/time.js";

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function getScoredUnpostedRecent(
  tableName: string,
  indexName: string,
  category: string,
  windowMs = RECENT_WINDOW_MS,
): Promise<Article[]> {
  const since = rfc3339(new Date(Date.now() - windowMs));
  const items: Article[] = [];
  let startKey: Record<string, unknown> | undefined;

  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: indexName,
        KeyConditionExpression: "posted = :p AND publishedAt >= :since",
        FilterExpression: "#cat = :c AND #st = :s AND #sc > :zero",
        ExpressionAttributeNames: { "#cat": "category", "#st": "status", "#sc": "score" },
        ExpressionAttributeValues: {
          ":p": "draft",
          ":since": since,
          ":c": category,
          ":s": "scored",
          ":zero": 0,
        },
        ScanIndexForward: false,
        ExclusiveStartKey: startKey,
      }),
    );
    items.push(...((out.Items ?? []) as Article[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);

  return items;
}

export async function markArticlePosted(tableName: string, slug: string, messageId: number): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET posted = :p, messageId = :m, #st = :confirmed, updatedAt = :u",
      ConditionExpression: "posted = :draft",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":p": "posted",
        ":draft": "draft",
        ":m": messageId,
        ":confirmed": "confirmed",
        ":u": rfc3339(),
      },
    }),
  );
}

export async function claimConfirmedPosting(tableName: string, slug: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { slug },
        UpdateExpression: "SET #st = :posting, updatedAt = :u",
        ConditionExpression:
          "#st = :confirmed AND posted = :draft AND (attribute_not_exists(messageId) OR messageId = :zero)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":posting": "posting",
          ":confirmed": "confirmed",
          ":draft": "draft",
          ":zero": 0,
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

export async function markArticlePostingFailed(tableName: string, slug: string): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET posted = :p, messageId = :m, updatedAt = :u",
      ConditionExpression: "posted = :draft",
      ExpressionAttributeValues: { ":p": "failed", ":m": 0, ":draft": "draft", ":u": rfc3339() },
    }),
  );
}

export async function claimForPosting(tableName: string, slug: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { slug },
        UpdateExpression: "SET #st = :posting, updatedAt = :u",
        ConditionExpression: "#st = :scored AND posted = :draft",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":posting": "posting",
          ":scored": "scored",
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

export async function getArticleBySlug(tableName: string, slug: string): Promise<Article | null> {
  const out = await ddb.send(new GetCommand({ TableName: tableName, Key: { slug } }));
  return (out.Item as Article | undefined) ?? null;
}

export async function updateArticleStatus(tableName: string, slug: string, status: ArticleStatus): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET #st = :s, updatedAt = :u",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: { ":s": status, ":u": rfc3339() },
    }),
  );
}

export interface AiFields {
  headline: string;
  summary: string;
  headlineRu: string;
  summaryRu: string;
  embedding: string;
}

export async function updateArticleAIFields(tableName: string, slug: string, fields: AiFields): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression:
        "SET summary = :s, headline = :h, summaryRu = :sr, headlineRu = :hr, embedding = :e, #st = :st, updatedAt = :u",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":s": fields.summary,
        ":h": fields.headline,
        ":sr": fields.summaryRu,
        ":hr": fields.headlineRu,
        ":e": fields.embedding,
        ":st": "confirmed",
        ":u": rfc3339(),
      },
    }),
  );
}

export async function updateLastPostedAt(tableName: string, channelId: string, at: Date = new Date()): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { id: channelId },
      UpdateExpression: "SET lastPostedAt = :t",
      ConditionExpression: "attribute_exists(id)",
      ExpressionAttributeValues: { ":t": rfc3339(at) },
    }),
  );
}

export async function getChannelState(tableName: string, channelId: string): Promise<ChannelState> {
  const out = await ddb.send(new GetCommand({ TableName: tableName, Key: { id: channelId } }));
  if (!out.Item) throw new Error(`channel not found: ${channelId}`);
  return out.Item as ChannelState;
}
