import { GetCommand, QueryCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db/client.js";
import { getChannel } from "../db/state.js";
import type { Article, ArticleStatus, ChannelState } from "../types.js";

export interface ListArticlesOptions {
  status?: ArticleStatus;
  posted?: "draft" | "posted" | "failed" | "all";
  limit?: number;
}

const INDEX_NAME = "PostedPublishedAtIndex";
const LIST_PAGE_SIZE = 100;

async function queryPostedPartition(
  tableName: string,
  posted: "draft" | "posted" | "failed",
  status: ArticleStatus | undefined,
  limit: number,
  maxPages: number,
): Promise<Article[]> {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = { ":p": posted };
  let filter: string | undefined;
  if (status) {
    names["#status"] = "status";
    values[":status"] = status;
    filter = "#status = :status";
  }
  const articles: Article[] = [];
  let startKey: Record<string, unknown> | undefined;

  for (let page = 0; page < maxPages && articles.length < limit; page++) {
    const out = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: INDEX_NAME,
        KeyConditionExpression: "posted = :p",
        FilterExpression: filter,
        ExpressionAttributeNames: Object.keys(names).length > 0 ? names : undefined,
        ExpressionAttributeValues: values,
        ScanIndexForward: false,
        Limit: LIST_PAGE_SIZE,
        ExclusiveStartKey: startKey,
      }),
    );
    articles.push(...((out.Items ?? []) as Article[]));
    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!startKey) break;
  }
  return articles;
}

export async function listArticles(tableName: string, options: ListArticlesOptions = {}): Promise<Article[]> {
  const limit = Math.min(options.limit ?? 20, 50);
  const posted = options.posted ?? "draft";
  const maxPages = 5;

  if (posted !== "all") {
    const rows = await queryPostedPartition(tableName, posted, options.status, limit, maxPages);
    return rows.slice(0, limit);
  }

  const partitions = await Promise.all(
    (["draft", "posted", "failed"] as const).map((p) =>
      queryPostedPartition(tableName, p, options.status, limit, maxPages),
    ),
  );
  return partitions
    .flat()
    .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
    .slice(0, limit);
}

export interface SearchArticlesOptions {
  status?: ArticleStatus;
  limit?: number;
  maxPages?: number;
}

export interface SearchArticlesResult {
  articles: Article[];
  scanned: number;
  complete: boolean;
}

export async function searchArticles(
  tableName: string,
  query: string,
  options: SearchArticlesOptions = {},
): Promise<SearchArticlesResult> {
  const limit = Math.min(options.limit ?? 10, 20);
  const maxPages = options.maxPages ?? 6;
  const pageSize = 100;

  const names: Record<string, string> = { "#title": "title", "#desc": "description" };
  const values: Record<string, unknown> = { ":q": query };
  const filters = ["(contains(#title, :q) OR contains(#desc, :q))"];

  if (options.status) {
    names["#status"] = "status";
    values[":status"] = options.status;
    filters.push("#status = :status");
  }

  const articles: Article[] = [];
  let scanned = 0;
  let startKey: Record<string, unknown> | undefined;
  let complete = false;

  for (let page = 0; page < maxPages; page++) {
    const out = await ddb.send(
      new ScanCommand({
        TableName: tableName,
        FilterExpression: filters.join(" AND "),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        Limit: pageSize,
        ExclusiveStartKey: startKey,
      }),
    );

    const items = (out.Items ?? []) as Article[];
    scanned += out.ScannedCount ?? pageSize;
    articles.push(...items);

    if (articles.length >= limit) {
      complete = out.LastEvaluatedKey === undefined;
      break;
    }

    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
    if (!startKey) {
      complete = true;
      break;
    }
  }

  articles.sort((a, b) => (a.publishedAt < b.publishedAt ? 1 : -1));

  return { articles: articles.slice(0, limit), scanned, complete };
}

export async function getArticle(tableName: string, slug: string): Promise<Article | null> {
  const out = await ddb.send(new GetCommand({ TableName: tableName, Key: { slug } }));
  return (out.Item as Article | undefined) ?? null;
}

export async function getChannelState(stateTable: string, channelId: string): Promise<ChannelState | null> {
  const out = await ddb.send(new GetCommand({ TableName: stateTable, Key: { id: channelId } }));
  return (out.Item as ChannelState | undefined) ?? null;
}

export async function setArticleDecision(
  tableName: string,
  slug: string,
  decision: "approved" | "rejected",
): Promise<void> {
  const now = new Date().toISOString().slice(0, 19) + "Z";
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { slug },
      UpdateExpression: "SET #st = :s, approval = :a, updatedAt = :u",
      ConditionExpression: "attribute_exists(slug)",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":s": decision === "approved" ? "confirmed" : "rejected",
        ":a": decision,
        ":u": now,
      },
    }),
  );
}
