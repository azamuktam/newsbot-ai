import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "./client.js";
import { rfc3339 } from "../utils/time.js";
import type { ApprovalStatus, Article, ArticleStatus } from "../types.js";

// Single place for all guarded article workflow transitions.

export interface ScoreMeta {
  model: string;
  promptHash: string;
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
        ExpressionAttributeValues: { ":scoring": "scoring", ":draft": "draft", ":u": rfc3339() },
      }),
    );
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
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
  const values: Record<string, unknown> = { ":sc": score, ":d": content, ":st": "scored", ":u": now };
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

export async function claimConfirmedPosting(tableName: string, slug: string): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { slug },
        UpdateExpression: "SET posted = :posting, updatedAt = :u",
        ConditionExpression:
          "#st = :confirmed AND posted = :draft AND approval = :approved AND (attribute_not_exists(messageId) OR messageId = :zero)",
        ExpressionAttributeNames: { "#st": "status" },
        ExpressionAttributeValues: {
          ":posting": "posting",
          ":confirmed": "confirmed",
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

export async function markArticlePosted(tableName: string, slug: string, messageId: number): Promise<void> {
  const now = rfc3339();
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression:
        "SET posted = :p, messageId = :m, #st = :confirmed, approval = :approved, enriched = :true, postedAt = :u, updatedAt = :u REMOVE publishQueuedAt",
      ConditionExpression: "posted = :posting",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":p": "posted",
        ":posting": "posting",
        ":m": messageId,
        ":confirmed": "confirmed",
        ":approved": "approved",
        ":true": true,
        ":u": now,
      },
    }),
  );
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

export async function markArticleUncertain(
  tableName: string,
  slug: string,
  options: { messageId?: number; error?: string } = {},
): Promise<void> {
  const now = rfc3339();
  const values: Record<string, unknown> = {
    ":u": "uncertain",
    ":posting": "posting",
    ":e": (options.error ?? "delivery uncertain; check the channel before resending").slice(0, 500),
    ":t": now,
  };
  let update = "SET posted = :u, lastError = :e, lastErrorAt = :t, updatedAt = :t";
  if (typeof options.messageId === "number") {
    update += ", messageId = :m";
    values[":m"] = options.messageId;
  }
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: update,
      ConditionExpression: "posted = :posting",
      ExpressionAttributeValues: values,
    }),
  );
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

export async function updateArticleStatus(
  tableName: string,
  slug: string,
  status: ArticleStatus,
): Promise<void> {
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

export async function updateArticleAIFields(
  tableName: string,
  slug: string,
  fields: AiFields,
): Promise<void> {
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

export async function setArticleDecision(
  tableName: string,
  slug: string,
  decision: "approved" | "rejected",
): Promise<void> {
  const now = rfc3339();
  const approved = decision === "approved";
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: approved
        ? "SET #st = :s, approval = :a, publishQueuedAt = :u, updatedAt = :u"
        : "SET #st = :s, approval = :a, updatedAt = :u",
      // Only a pending review can be decided; late/competing callbacks lose.
      ConditionExpression:
        "#st = :sent AND posted = :draft AND (approval = :pending OR attribute_not_exists(approval))",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":s": approved ? "confirmed" : "rejected",
        ":a": approved ? "approved" : "rejected",
        ":sent": "sent_for_confirmation",
        ":pending": "pending",
        ":draft": "draft",
        ":u": now,
      },
    }),
  );
}

/**
 * Explicit recovery for an uncertain delivery after an operator has checked
 * the Telegram channel. `confirm-posted` records a known message ID without
 * resending; `requeue-uncertain` is only allowed when no messageId was ever
 * recorded (so a known-live post can never be resent).
 */
export async function confirmUncertainPosted(
  tableName: string,
  slug: string,
  messageId?: number,
): Promise<void> {
  const now = rfc3339();
  const values: Record<string, unknown> = {
    ":posted": "posted",
    ":uncertain": "uncertain",
    ":confirmed": "confirmed",
    ":approved": "approved",
    ":u": now,
  };
  let update =
    "SET posted = :posted, #st = :confirmed, approval = :approved, postedAt = :u, updatedAt = :u REMOVE lastError, lastErrorAt, searchIndexedAt";
  let condition = "posted = :uncertain";
  if (typeof messageId === "number") {
    update = update.replace("posted = :posted,", "posted = :posted, messageId = :m,");
    values[":m"] = messageId;
  } else {
    condition += " AND attribute_exists(messageId) AND messageId > :zero";
    values[":zero"] = 0;
  }
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: update,
      ConditionExpression: condition,
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: values,
    }),
  );
}

export async function requeueUncertainArticle(tableName: string, slug: string): Promise<void> {
  const now = rfc3339();
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression:
        "SET posted = :draft, #st = :scored, approval = :none, updatedAt = :u REMOVE lastError, lastErrorAt",
      // Never requeue if a Telegram message ID was recorded: it may be live.
      ConditionExpression: "posted = :uncertain AND (attribute_not_exists(messageId) OR messageId = :zero)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":draft": "draft",
        ":scored": "scored",
        ":none": "none",
        ":uncertain": "uncertain",
        ":zero": 0,
        ":u": now,
      },
    }),
  );
}

export async function markArticleSearchIndexed(tableName: string, slug: string): Promise<void> {
  const now = rfc3339();
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET searchIndexedAt = :u, updatedAt = :u REMOVE searchIndexError",
      ExpressionAttributeValues: { ":u": now },
    }),
  );
}

export async function markArticleSearchIndexError(
  tableName: string,
  slug: string,
  error: string,
): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET searchIndexError = :e, updatedAt = :u",
      ExpressionAttributeValues: { ":e": error.slice(0, 500), ":u": rfc3339() },
    }),
  );
}

export async function updateLastPostedAt(
  tableName: string,
  channelId: string,
  at: Date = new Date(),
): Promise<void> {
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

export type { Article };
