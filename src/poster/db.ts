import { GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db/client.js";
import { getChannel } from "../db/state.js";
import { rfc3339 } from "../utils/time.js";
import type { Article, ChannelState } from "../types.js";

export {
  claimConfirmedPosting,
  claimForPosting,
  markArticlePosted,
  markArticlePostingFailed,
  markArticleUncertain,
  markPendingReview,
  releasePostingClaim,
  setArticleApproval,
  updateArticleAIFields,
  updateArticleStatus,
  updateLastPostedAt,
} from "../db/workflow.js";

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

export async function getArticleBySlug(tableName: string, slug: string): Promise<Article | null> {
  const out = await ddb.send(new GetCommand({ TableName: tableName, Key: { slug } }));
  return (out.Item as Article | undefined) ?? null;
}

export async function getChannelState(tableName: string, channelId: string): Promise<ChannelState> {
  return getChannel(tableName, channelId);
}
