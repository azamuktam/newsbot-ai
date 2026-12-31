import type { DbAdapter } from "../rag/sql.js";
import type OpenAI from "openai";
import { embedTexts } from "../ai/embeddings.js";
import type Anthropic from "@anthropic-ai/sdk";
import { semanticSearch, type SearchHit } from "./pgvector.js";
import { rerankWithModel } from "./rerank.js";
import { remainingMs, withDeadline } from "../utils/deadline.js";

export interface HybridHit extends SearchHit {
  rrf: number;
  denseRank: number | null;
  keywordRank: number | null;
  keywordScore: number | null;
}

export interface HybridOptions {
  limit?: number;
  candidateLimit?: number;
  category?: string;
  status?: string;
  since?: string;
  days?: number;
  rrfK?: number;
  deadline?: number;
}

export interface KeywordHit extends SearchHit {
  keywordScore: number;
}

export async function keywordSearch(
  pool: DbAdapter,
  query: string,
  options: { limit?: number; category?: string; status?: string; since?: string; deadline?: number } = {},
): Promise<KeywordHit[]> {
  const limit = options.limit ?? 20;
  const params: unknown[] = [query];
  const filters: string[] = [];

  if (options.category) {
    params.push(options.category);
    filters.push(`category = $${params.length}`);
  }
  if (options.status) {
    params.push(options.status);
    filters.push(`status = $${params.length}`);
  }
  if (options.since) {
    params.push(options.since);
    filters.push(`published_at >= $${params.length}::timestamptz`);
  }
  params.push(limit);

  const where = filters.length > 0 ? `AND ${filters.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT slug, title, link, category, status, published_at,
            ts_rank(tsv, plainto_tsquery('english', $1)) AS score
     FROM (
       SELECT slug, title, link, category, status, published_at,
              to_tsvector('english', title || ' ' || coalesce(description, '')) AS tsv
       FROM articles
     ) s
     WHERE tsv @@ plainto_tsquery('english', $1) ${where}
     ORDER BY score DESC, published_at DESC
     LIMIT $${params.length}`,
    params,
    { deadline: options.deadline },
  );

  return rows.map((row) => ({
    slug: row.slug,
    title: row.title,
    link: row.link ?? undefined,
    category: row.category,
    status: row.status ?? null,
    publishedAt: new Date(row.published_at).toISOString(),
    similarity: 0,
    keywordScore: Number(row.score),
  }));
}

export function reciprocalRankFusion(
  lists: { slug: string; weight?: number }[][],
  k = 60,
): Map<string, number> {
  const scores = new Map<string, number>();

  for (const list of lists) {
    list.forEach((item, index) => {
      const rank = index + 1;
      const contribution = (item.weight ?? 1) / (k + rank);
      scores.set(item.slug, (scores.get(item.slug) ?? 0) + contribution);
    });
  }

  return scores;
}

export async function hybridSearch(
  pool: DbAdapter,
  embedClient: OpenAI,
  query: string,
  options: HybridOptions = {},
): Promise<HybridHit[]> {
  const limit = options.limit ?? 5;
  const candidateLimit = options.candidateLimit ?? 20;
  const rrfK = options.rrfK ?? 60;
  const since = resolveSince(options);

  const [queryVector] = options.deadline
    ? await withDeadline(remainingMs(options.deadline), (signal) => embedTexts(embedClient, [query], { signal }))
    : await embedTexts(embedClient, [query]);

  const [dense, keyword] = await Promise.all([
    semanticSearch(pool, queryVector, {
      limit: candidateLimit,
      category: options.category,
      status: options.status,
      since,
      deadline: options.deadline,
    }),
    keywordSearch(pool, query, {
      limit: candidateLimit,
      category: options.category,
      status: options.status,
      since,
      deadline: options.deadline,
    }),
  ]);

  const denseRank = new Map(dense.map((hit, index) => [hit.slug, index + 1]));
  const keywordRank = new Map(keyword.map((hit, index) => [hit.slug, index + 1]));
  const keywordScore = new Map(keyword.map((hit) => [hit.slug, hit.keywordScore]));
  const bySlug = new Map<string, SearchHit>();
  for (const hit of dense) bySlug.set(hit.slug, hit);
  for (const hit of keyword) if (!bySlug.has(hit.slug)) bySlug.set(hit.slug, hit);

  const fused = reciprocalRankFusion(
    [
      dense.map((hit) => ({ slug: hit.slug })),
      keyword.map((hit) => ({ slug: hit.slug })),
    ],
    rrfK,
  );

  return [...fused.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([slug, rrf]) => {
      const hit = bySlug.get(slug) as SearchHit;
      return {
        ...hit,
        rrf,
        denseRank: denseRank.get(slug) ?? null,
        keywordRank: keywordRank.get(slug) ?? null,
        keywordScore: keywordScore.get(slug) ?? null,
      };
    });
}

function resolveSince(options: { since?: string; days?: number }): string | undefined {
  if (options.since) return options.since;
  if (options.days && options.days > 0) {
    return new Date(Date.now() - options.days * 24 * 60 * 60 * 1000).toISOString();
  }
  return undefined;
}

export interface AdminSearchOptions extends HybridOptions {
  rerank?: boolean;
  llmClient?: Anthropic;
  model?: string;
}

export const MIN_SIMILARITY = 0.45;

export interface AdminSearchResult {
  query: string;
  total: number;
  results: HybridHit[];
}

export async function searchForAdmin(
  pool: DbAdapter,
  embedClient: OpenAI,
  query: string,
  options: AdminSearchOptions = {},
): Promise<AdminSearchResult> {
  const limit = options.limit ?? 5;
  const candidates = await hybridSearch(pool, embedClient, query, {
    ...options,
    limit: 50,
    candidateLimit: 20,
  });
  const shortlist = candidates
    .filter((hit) => hit.similarity >= MIN_SIMILARITY || hit.keywordRank !== null)
    .slice(0, 20);

  if (shortlist.length === 0) return { query, total: 0, results: [] };

  let ordered = shortlist;
  if (options.rerank && options.llmClient) {
    const model = options.model ?? "deepseek-flash";
    const slugs = await rerankWithModel({
      client: options.llmClient,
      model,
      query,
      candidates: shortlist.map((hit) => ({
        slug: hit.slug,
        title: hit.title,
        snippet: hit.link,
      })),
      topN: limit,
      deadline: options.deadline,
    });
    const bySlug = new Map(shortlist.map((hit) => [hit.slug, hit]));
    ordered = slugs.map((slug) => bySlug.get(slug)).filter((hit): hit is HybridHit => Boolean(hit));
  }

  return { query, total: shortlist.length, results: ordered.slice(0, limit) };
}
