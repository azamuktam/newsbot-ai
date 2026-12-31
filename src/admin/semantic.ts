import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import type { DbAdapter } from "../rag/sql.js";
import { createDeepSeekClient } from "../ai/client.js";
import { createEmbeddingClient } from "../ai/embeddings.js";
import { createPool } from "../rag/pgvector.js";
import { searchForAdmin, type HybridHit } from "../rag/hybrid.js";
import { loadSearchConfig } from "./config.js";

interface SemanticDeps {
  pool: DbAdapter;
  embedClient: OpenAI;
  llmClient: Anthropic;
  model: string;
}

let depsPromise: Promise<SemanticDeps> | null = null;

async function getDeps(): Promise<SemanticDeps> {
  if (!depsPromise) {
    depsPromise = (async () => {
      const cfg = loadSearchConfig();
      const [embedClient, llmClient] = await Promise.all([
        createEmbeddingClient(),
        createDeepSeekClient(cfg.deepseekApiUrl),
      ]);
      return { pool: createPool(), embedClient, llmClient, model: cfg.model };
    })().catch((err) => {
      depsPromise = null;
      throw err;
    });
  }
  return depsPromise;
}

export interface SemanticSearchArgs {
  query: string;
  category?: string;
  days?: number;
  status?: string;
  limit?: number;
  deadline?: number;
}

export interface SemanticSearchHit {
  slug: string;
  title: string;
  link?: string;
  category: string;
  status?: string | null;
  publishedAt: string;
  similarity: number;
  rrf: number;
}

export interface SemanticSearchResult {
  query: string;
  count: number;
  results: SemanticSearchHit[];
}

function compact(hit: HybridHit): SemanticSearchHit {
  return {
    slug: hit.slug,
    title: hit.title,
    link: hit.link,
    category: hit.category,
    status: hit.status ?? null,
    publishedAt: hit.publishedAt,
    similarity: Number(hit.similarity.toFixed(3)),
    rrf: Number(hit.rrf.toFixed(4)),
  };
}

export async function semanticSearchAdmin(args: SemanticSearchArgs): Promise<SemanticSearchResult> {
  const deps = await getDeps();
  const result = await searchForAdmin(deps.pool, deps.embedClient, args.query, {
    limit: args.limit ?? 5,
    category: args.category,
    days: args.days,
    status: args.status ?? "confirmed",
    rerank: true,
    llmClient: deps.llmClient,
    model: deps.model,
    deadline: args.deadline,
  });

  return {
    query: args.query,
    count: result.results.length,
    results: result.results.map(compact),
  };
}
