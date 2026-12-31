import type Anthropic from "@anthropic-ai/sdk"
import { z } from "zod"
import type { Article } from "../types.js"
import { getArticle, getChannelState, listArticles, searchArticles } from "./db.js"
import { semanticSearchAdmin } from "./semantic.js"
import { getUsageReport } from "./usage.js"

export interface ToolContext {
  newsTable: string
  stateTable: string
  channelId: string
  deadline?: number
}

export const LIST_LIMIT_MAX = 10
export const SEARCH_LIMIT_MAX = 5
export const SEMANTIC_LIMIT_MAX = 5
export const USAGE_HOURS_MAX = 72

export const toolNames = [
  "list_articles",
  "semantic_search",
  "search_articles",
  "get_article",
  "get_channel_state",
  "usage_report",
] as const
export type ToolName = (typeof toolNames)[number]

const toolNameSchema = z.enum(toolNames)

export const statusSchema = z.enum([
  "draft",
  "scored",
  "confirmed",
  "rejected",
  "sent_for_confirmation",
  "sent_confirm_failed",
])

export const listArticlesInput = z.object({
  status: statusSchema.optional(),
  posted: z.enum(["draft", "posted", "failed", "all"]).optional(),
  limit: z.number().int().min(1).max(LIST_LIMIT_MAX).optional(),
})

export const searchArticlesInput = z.object({
  query: z.string().min(1),
  status: statusSchema.optional(),
  limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).optional(),
})

export const semanticSearchInput = z.object({
  query: z.string().min(1),
  category: z.string().min(1).optional(),
  days: z.number().int().min(1).max(3650).optional(),
  status: statusSchema.optional(),
  limit: z.number().int().min(1).max(SEMANTIC_LIMIT_MAX).optional(),
})

export const getArticleInput = z.object({
  slug: z.string().min(1),
})

export const getChannelStateInput = z.object({
  channelId: z.string().min(1).optional(),
})

export const usageReportInput = z.object({
  hours: z.number().int().min(1).max(USAGE_HOURS_MAX).optional(),
})

const LIST_CAP = LIST_LIMIT_MAX
const SEARCH_CAP = SEARCH_LIMIT_MAX
const DESCRIPTION_CAP = 2000

export const adminTools: Anthropic.Tool[] = [
  {
    name: "list_articles",
    description:
      "List recent articles from the news table. Optionally filter by workflow status and posting state. Returns compact rows (no full text). Default shows drafts only.",
    input_schema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["draft", "scored", "confirmed", "rejected", "sent_for_confirmation", "sent_confirm_failed"],
          description: "Only return articles with this status",
        },
        posted: {
          type: "string",
          enum: ["draft", "posted", "failed", "all"],
          description: "Posting state filter: draft (default), posted, failed, or all (merges draft/posted/failed, newest first)",
        },
        limit: { type: "integer", minimum: 1, maximum: LIST_LIMIT_MAX, description: `Max rows, default ${LIST_LIMIT_MAX}` },
      },
    },
  },
  {
    name: "semantic_search",
    description:
      "Hybrid semantic search over the posted news archive (keyword + vector similarity, reranked). Use this first for 'find the article about X', 'what did we post about X', or topic questions; it handles synonyms and is case-insensitive. Optional filters: category, days (recency), status, limit. Results include slug and link - cite them exactly and never invent a slug. A similarity below about 0.45 is usually an unrelated article (dense search always returns something): only cite a low-similarity result if the title clearly matches the question. If count is 0 or nothing is genuinely relevant, retry once with a shorter keyword or drop filters, then say it was not found instead of citing unrelated articles.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search words, a short phrase, or a natural-language question" },
        category: { type: "string", description: "Filter by category, e.g. world, football, business" },
        days: { type: "integer", minimum: 1, maximum: 3650, description: "Only articles published in the last N days" },
        status: {
          type: "string",
          enum: ["draft", "scored", "confirmed", "rejected", "sent_for_confirmation", "sent_confirm_failed"],
          description: "Filter by article status",
        },
        limit: { type: "integer", minimum: 1, maximum: SEMANTIC_LIMIT_MAX, description: `Max results, default ${SEMANTIC_LIMIT_MAX}` },
      },
      required: ["query"],
    },
  },
  {
    name: "search_articles",
    description:
      "Case-sensitive substring search over article titles and descriptions. Use it for 'find the article about X'. It scans only part of the table, so an empty result is not proof the article does not exist; call it again with a shorter keyword.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Word or phrase to match, same letter case as expected" },
        status: {
          type: "string",
          enum: ["draft", "scored", "confirmed", "rejected", "sent_for_confirmation", "sent_confirm_failed"],
          description: "Only return articles with this status",
        },
        limit: { type: "integer", minimum: 1, maximum: SEARCH_LIMIT_MAX, description: `Max rows, default ${SEARCH_LIMIT_MAX}` },
      },
      required: ["query"],
    },
  },
  {
    name: "get_article",
    description: "Fetch one article by slug, including headline, summary, score and status.",
    input_schema: {
      type: "object",
      properties: { slug: { type: "string", description: "Article slug (primary key)" } },
      required: ["slug"],
    },
  },
  {
    name: "get_channel_state",
    description: "Fetch channel state: last posted time and whether prompts are configured.",
    input_schema: {
      type: "object",
      properties: { channelId: { type: "string", description: "Defaults to the configured channel" } },
    },
  },
  {
    name: "usage_report",
    description:
      "Cost and latency report from Lambda traces. Use for questions like 'what is taking much?', 'what is slow?', 'how much did we spend?' or 'any errors?'. Returns trace count, total/avg cost, p50/p95 duration, errors, per-Lambda breakdown and average tool time.",
    input_schema: {
      type: "object",
      properties: {
        hours: { type: "integer", minimum: 1, maximum: 72, description: "Look back this many hours, default 24" },
      },
    },
  },
]

export function isToolName(value: string): value is ToolName {
  return toolNameSchema.safeParse(value).success
}

function compactArticle(article: Article) {
  return {
    slug: article.slug,
    title: article.title,
    source: article.source,
    category: article.category,
    status: article.status,
    posted: article.posted,
    score: article.score ?? null,
    publishedAt: article.publishedAt,
    link: article.link,
  }
}

function fullArticle(article: Article) {
  return {
    ...compactArticle(article),
    headline: article.headline ?? null,
    summary: article.summary ?? null,
    headlineRu: article.headlineRu ?? null,
    summaryRu: article.summaryRu ?? null,
    description: article.description.slice(0, DESCRIPTION_CAP),
    hasEmbedding: Boolean(article.embedding),
    messageId: article.messageId ?? null,
  }
}

export async function runTool(x: ToolContext, name: ToolName, input: unknown): Promise<unknown> {
  switch (name) {
    case "list_articles": {
      const args = listArticlesInput.parse(input)
      const rows = await listArticles(x.newsTable, {
        ...args,
        limit: Math.min(args.limit ?? LIST_CAP, LIST_CAP),
      })
      const articles = rows.slice(0, LIST_CAP).map(compactArticle)
      return { count: articles.length, capped: false, articles }
    }

    case "semantic_search": {
      const args = semanticSearchInput.parse(input)
      return await semanticSearchAdmin({
        ...args,
        limit: Math.min(args.limit ?? SEARCH_CAP, SEARCH_CAP),
        deadline: x.deadline,
      })
    }

    case "search_articles": {
      const args = searchArticlesInput.parse(input)
      const result = await searchArticles(x.newsTable, args.query, {
        status: args.status,
        limit: Math.min(args.limit ?? SEARCH_CAP, SEARCH_CAP),
      })
      const articles = result.articles.slice(0, SEARCH_CAP).map(compactArticle)
      return {
        count: articles.length,
        scanned: result.scanned,
        complete: result.complete,
        articles,
      }
    }

    case "get_article": {
      const { slug } = getArticleInput.parse(input)
      const article = await getArticle(x.newsTable, slug)
      return article ? { found: true, article: fullArticle(article) } : { found: false, slug }
    }

    case "get_channel_state": {
      const { channelId } = getChannelStateInput.parse(input)
      const state = await getChannelState(x.stateTable, channelId ?? x.channelId)
      if (!state) return { found: false, channelId: channelId ?? x.channelId }
      return {
        found: true,
        state: {
          id: state.id,
          name: state.name ?? null,
          lastPostedAt: state.lastPostedAt ?? null,
          hasScorePrompt: Boolean(state.score_prompt),
          hasPrompt: Boolean(state.prompt),
        },
      }
    }

    case "usage_report": {
      const { hours } = usageReportInput.parse(input)
      const budgetMs = x.deadline
        ? Math.max(1000, Math.min(15_000, x.deadline - Date.now()))
        : 15_000
      return await getUsageReport(hours ?? 24, undefined, budgetMs)
    }

    default: {
      const exhaustive: never = name
      throw new Error(`Unknown tool: ${String(exhaustive)}`)
    }
  }
}
