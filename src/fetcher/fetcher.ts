import { createHash } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db/client.js";
import { rfc3339 } from "../utils/time.js";
import type { Article } from "../types.js";

export interface NewsItem {
  title: string;
  link: string;
  slug: string;
  legacySlug?: string;
  description: string;
  publishedAt: Date;
  source: string;
  thumbnail: string;
  category: string;
}

export interface FeedConfig {
  source: string;
  rssUrl: string;
  category: string;
  thumbnail: (item: Record<string, unknown>) => string;
  cleanDescription: (raw: string) => string;
}

const BBC_RSS = "https://feeds.bbci.co.uk/news/world/rss.xml";
const GUARDIAN_RSS = "https://www.theguardian.com/world/rss";
const SKY_RSS = "https://feeds.skynews.com/feeds/rss/world.xml";

const FEED_TIMEOUT_MS = 15_000;
const MAX_FEED_BYTES = 3 * 1024 * 1024;
const MAX_DESCRIPTION_CHARS = 8_000;
const MAX_TITLE_CHARS = 500;
const MAX_LINK_CHARS = 2_000;
const MAX_THUMBNAIL_CHARS = 2_000;
// Slightly tighter than the 24h scoring window so written items are still scoreable.
const STALE_WINDOW_MS = 23 * 60 * 60 * 1000;
const SAVE_CONCURRENCY = 5;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
});

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  rsquo: "\u2019",
  lsquo: "\u2018",
  rdquo: "\u201d",
  ldquo: "\u201c",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  copy: "\u00a9",
  reg: "\u00ae",
  trade: "\u2122",
  euro: "\u20ac",
  pound: "\u00a3",
  laquo: "\u00ab",
  raquo: "\u00bb",
  bull: "\u2022",
};

function codePointToString(code: number, fallback: string): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return fallback;
  if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) return fallback;
  return String.fromCodePoint(code);
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      return codePointToString(Number.parseInt(entity.slice(2), 16), match);
    }
    if (entity.startsWith("#")) {
      return codePointToString(Number.parseInt(entity.slice(1), 10), match);
    }
    return NAMED_ENTITIES[entity] ?? match;
  });
}

export function extractRawSlug(link: string): string {
  const withoutFragment = link.split("#")[0];
  const withoutQuery = withoutFragment.split("?")[0];
  if (/\/$/.test(withoutQuery)) return "";
  const parts = withoutQuery.split("/");
  return parts[parts.length - 1] ?? "";
}

export function shortSlug(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 12);
}

// Legacy identity hashed only the final URL segment, which collides across
// publishers. Kept to detect already-ingested rows.
export function legacySlugForLink(link: string): string {
  const normalized = link.split("#")[0].split("?")[0].replace(/\/+$/, "");
  const raw = extractRawSlug(link);
  if (raw) return shortSlug(raw);
  return shortSlug(normalized);
}

export function canonicalSlugForLink(link: string): string {
  let normalized: string;
  try {
    const url = new URL(link);
    url.hash = "";
    url.search = "";
    normalized = url.toString().replace(/\/+$/, "");
  } catch {
    normalized = link.split("#")[0].split("?")[0].replace(/\/+$/, "");
  }
  return shortSlug(normalized);
}

export function slugForLink(link: string): string {
  return canonicalSlugForLink(link);
}

export function cleanDescription(raw: string, suffixes: string[] = []): string {
  let s = raw
    .replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\s*\/\s*(p|li|div|h[1-6])\s*>/gi, "\n\n")
    .replace(/<\s*p(\s[^>]*)?>/gi, "")
    .replace(/<\s*li(\s[^>]*)?>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  s = s.replace(/\n{3,}/g, "\n\n").trim();
  for (const suffix of suffixes) {
    if (s.endsWith(suffix)) s = s.slice(0, s.length - suffix.length).trim();
  }
  if (s.length > MAX_DESCRIPTION_CHARS) s = s.slice(0, MAX_DESCRIPTION_CHARS).trimEnd();
  return s;
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object" && "#text" in value) return String((value as Record<string, unknown>)["#text"] ?? "");
  return "";
}

function attrUrl(value: unknown): string {
  const first = asArray(value as Record<string, unknown> | Record<string, unknown>[])[0];
  if (!first || typeof first !== "object") return "";
  return String((first as Record<string, unknown>)["@_url"] ?? "");
}

const BBC_SUFFIXES: string[] = [];
const GUARDIAN_SUFFIXES = [
  "Continue reading...",
  "Follow our Australia news live blog for latest updates",
  "Get our breaking news email, free app or daily news podcast",
  "UK politics live – latest updates",
];
const SKY_SUFFIXES = ["Continue reading...", "Get the latest news from Sky"];

export const FEEDS: FeedConfig[] = [
  {
    source: "BBC",
    rssUrl: BBC_RSS,
    category: "world",
    thumbnail: (item) => attrUrl(item.thumbnail).replace("/standard/240/", "/standard/1440/"),
    cleanDescription: (raw) => cleanDescription(raw, BBC_SUFFIXES),
  },
  {
    source: "Guardian",
    rssUrl: GUARDIAN_RSS,
    category: "world",
    thumbnail: (item) => {
      const contents = asArray(item.content as Record<string, unknown> | Record<string, unknown>[]);
      const last = contents[contents.length - 1];
      return last ? String((last as Record<string, unknown>)["@_url"] ?? "") : "";
    },
    cleanDescription: (raw) => cleanDescription(raw, GUARDIAN_SUFFIXES),
  },
  {
    source: "SkyNews",
    rssUrl: SKY_RSS,
    category: "world",
    thumbnail: (item) => attrUrl(item.thumbnail).replace("/240/", "/1440/"),
    cleanDescription: (raw) => cleanDescription(raw, SKY_SUFFIXES),
  },
];

function parseItemDate(item: Record<string, unknown>): Date | null {
  const candidates = [item.pubDate, item.date, item.published, item.updated].flatMap((value) => asArray(value));
  for (const candidate of candidates) {
    const raw = text(candidate).trim();
    if (!raw) continue;
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

async function readTextCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const buf = Buffer.from(await res.text());
    if (buf.length > maxBytes) throw new Error(`feed response too large (>${maxBytes} bytes)`);
    return buf.toString("utf8");
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`feed response too large (>${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function fetchFeed(feed: FeedConfig, fetchImpl: typeof fetch = fetch): Promise<NewsItem[]> {
  const res = await fetchImpl(feed.rssUrl, {
    signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    headers: { "user-agent": "Mozilla/5.0 (compatible; newsbot/1.0)" },
  });
  if (!res.ok) throw new Error(`http status ${res.status} for ${feed.rssUrl}`);

  const xml = await readTextCapped(res, MAX_FEED_BYTES);
  const doc = parser.parse(xml) as Record<string, unknown>;
  const channel = ((doc.rss as Record<string, unknown> | undefined)?.channel ?? doc.channel) as
    | Record<string, unknown>
    | undefined;
  if (!channel) throw new Error(`no channel in feed ${feed.rssUrl}`);

  const rawItems = asArray(channel.item as Record<string, unknown> | Record<string, unknown>[]);
  const result: NewsItem[] = [];
  const staleBefore = Date.now() - STALE_WINDOW_MS;

  for (const raw of rawItems) {
    const item = raw as Record<string, unknown>;
    const link = text(item.link).trim();
    const title = decodeEntities(text(item.title)).trim();
    if (!link || !/^https?:\/\//i.test(link)) continue;
    if (!title) continue;

    const publishedAt = parseItemDate(item);
    if (!publishedAt) {
      console.warn(`Skipping ${feed.source} item with unparseable date: ${link}`);
      continue;
    }
    if (publishedAt.getTime() < staleBefore) continue;

    result.push({
      title: title.slice(0, MAX_TITLE_CHARS),
      link: link.slice(0, MAX_LINK_CHARS),
      slug: slugForLink(link),
      legacySlug: legacySlugForLink(link),
      description: feed.cleanDescription(text(item.description)),
      publishedAt,
      source: feed.source,
      thumbnail: feed.thumbnail(item).slice(0, MAX_THUMBNAIL_CHARS),
      category: feed.category,
    });
  }

  return result;
}

export interface FeedResult {
  feed: FeedConfig;
  items: NewsItem[];
  error?: string;
}

export async function fetchAllFeeds(fetchImpl: typeof fetch = fetch): Promise<FeedResult[]> {
  return Promise.all(
    FEEDS.map(async (feed) => {
      try {
        const items = await fetchFeed(feed, fetchImpl);
        return { feed, items };
      } catch (err) {
        return { feed, items: [] as NewsItem[], error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
}

export async function saveNewsItems(tableName: string, items: NewsItem[]): Promise<{ saved: number; skipped: number; errors: string[] }> {
  let saved = 0;
  let skipped = 0;
  const errors: string[] = [];
  const now = rfc3339();
  let next = 0;

  async function putOne(item: NewsItem): Promise<void> {
    // Compatibility plan for legacy segment-hashed slugs: if an old row exists
    // under that identity, treat the item as already ingested instead of
    // inserting the same link again under the new canonical slug.
    const legacySlug = item.legacySlug ?? legacySlugForLink(item.link);
    if (legacySlug && legacySlug !== item.slug) {
      try {
        const existing = await ddb.send(
          new GetCommand({ TableName: tableName, Key: { slug: legacySlug } }),
        );
        if (existing.Item) {
          skipped++;
          return;
        }
      } catch (err) {
        errors.push(`${item.slug}: legacy lookup failed: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    }

    const publishedUnix = Math.floor(item.publishedAt.getTime() / 1000);
    const article: Article = {
      slug: item.slug,
      title: item.title,
      description: item.description,
      link: item.link,
      posted: "draft",
      status: "draft",
      enriched: false,
      approval: "none",
      publishedAt: item.publishedAt.toISOString().slice(0, 19) + "Z",
      createdAt: now,
      updatedAt: now,
      thumbnail: item.thumbnail,
      source: item.source,
      category: item.category,
      // Kept for Go parity; TTL on NewsbotData is intentionally disabled (would purge posted history).
      expirationTime: publishedUnix + 2 * 24 * 60 * 60,
    };

    try {
      await ddb.send(
        new PutCommand({
          TableName: tableName,
          Item: article,
          ConditionExpression: "attribute_not_exists(slug)",
        }),
      );
      saved++;
    } catch (err) {
      if (err instanceof Error && err.name === "ConditionalCheckFailedException") {
        skipped++;
        return;
      }
      errors.push(`${item.slug}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function worker(): Promise<void> {
    while (next < items.length) {
      const item = items[next++];
      await putOne(item);
    }
  }

  await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, items.length) }, () => worker()));
  return { saved, skipped, errors };
}

export async function fetcherHandler(options: { dryRun?: boolean; fetchImpl?: typeof fetch } = {}): Promise<void> {
  const tableName = process.env.NEWS_TABLE ?? (process.env.AWS_LAMBDA_FUNCTION_NAME ? "" : "NewsbotData");
  if (!tableName) throw new Error("Missing required environment variable: NEWS_TABLE");
  const results = await fetchAllFeeds(options.fetchImpl);
  const feedErrors: string[] = [];
  const saveErrors: string[] = [];

  await Promise.all(
    results.map(async ({ feed, items, error }) => {
      if (error) {
        feedErrors.push(`${feed.source}: ${error}`);
        console.error(`ERROR fetching ${feed.category} ${feed.source}: ${error}`);
        return;
      }
      if (items.length === 0) {
        console.log(`INFO: no ${feed.category} articles fetched from ${feed.source}`);
        return;
      }
      if (options.dryRun) {
        console.log(`DRY RUN ${feed.source}: ${items.length} items; sample: ${JSON.stringify(items[0])}`);
        return;
      }
      const { saved, skipped, errors } = await saveNewsItems(tableName, items);
      console.log(`INFO: ${feed.source}: saved ${saved}, skipped ${skipped} existing, errors ${errors.length}`);
      for (const e of errors) {
        saveErrors.push(`${feed.source}: ${e}`);
        console.error(`save error: ${e}`);
      }
    }),
  );

  if (!options.dryRun) {
    if (feedErrors.length > 0) {
      throw new Error(`${feedErrors.length}/${results.length} feed(s) failed: ${feedErrors.join("; ")}`);
    }
    if (saveErrors.length > 0) {
      throw new Error(`${saveErrors.length} article(s) failed to save: ${saveErrors.slice(0, 3).join("; ")}`);
    }
  }
}
