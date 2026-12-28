import { GetCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db/client.js";
import type { ApprovalStatus, Article, ArticleStatus, ChannelState } from "../types.js";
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
      UpdateExpression:
        "SET posted = :p, messageId = :m, #st = :confirmed, approval = :approved, enriched = :true, updatedAt = :u",
      ConditionExpression: "posted = :posting",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":p": "posted",
        ":posting": "posting",
        ":m": messageId,
        ":confirmed": "confirmed",
        ":approved": "approved",
        ":true": true,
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
        UpdateExpression: "SET posted = :posting, updatedAt = :u",
        ConditionExpression:
          "posted = :draft AND approval = :approved AND (attribute_not_exists(messageId) OR messageId = :zero)",
        ExpressionAttributeValues: {
          ":posting": "posting",
          ":draft": "draft",
          ":approved": "approved",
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
      ConditionExpression: "posted = :posting",
      ExpressionAttributeValues: { ":p": "failed", ":m": 0, ":posting": "posting", ":u": rfc3339() },
    }),
  );
}

export async function claimForPosting(tableName: string, slug: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { slug },
        UpdateExpression: "SET posted = :posting, updatedAt = :u",
        ConditionExpression:
          "#st = :scored AND posted = :draft AND (attribute_not_exists(approval) OR approval = :none)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":posting": "posting",
          ":scored": "scored",
          ":draft": "draft",
          ":none": "none",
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

export async function markPendingReview(tableName: string, slug: string): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET posted = :draft, approval = :pending, #st = :sent, updatedAt = :u",
      ConditionExpression: "posted = :posting",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":draft": "draft",
        ":posting": "posting",
        ":pending": "pending",
        ":sent": "sent_for_confirmation",
        ":u": rfc3339(),
      },
    }),
  );
}

export async function releasePostingClaim(
  tableName: string,
  slug: string,
  approval: ApprovalStatus,
  status: ArticleStatus,
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET posted = :draft, approval = :a, #st = :s, updatedAt = :u",
      ConditionExpression: "posted = :posting",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":draft": "draft",
        ":posting": "posting",
        ":a": approval,
        ":s": status,
        ":u": rfc3339(),
      },
    }),
  );
}

export async function setArticleApproval(
  tableName: string,
  slug: string,
  approval: ApprovalStatus,
  status?: ArticleStatus,
): Promise<void> {
  const update = status
    ? "SET approval = :a, #st = :s, updatedAt = :u"
    : "SET approval = :a, updatedAt = :u";
  const values: Record<string, unknown> = { ":a": approval, ":u": rfc3339() };
  const names: Record<string, string> | undefined = status ? { "#st": "status" } : undefined;
  if (status) values[":s"] = status;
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
        "SET summary = :s, headline = :h, summaryRu = :sr, headlineRu = :hr, embedding = :e, enriched = :true, updatedAt = :u",
      ExpressionAttributeValues: {
        ":s": fields.summary,
        ":h": fields.headline,
        ":sr": fields.summaryRu,
        ":hr": fields.headlineRu,
        ":e": fields.embedding,
        ":true": true,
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
