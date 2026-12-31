import { createDeepSeekClient } from "../ai/client.js";
import { createEmbeddingClient, embedTexts, embeddingTextFor } from "../ai/embeddings.js";
import { summarizeArticle } from "../ai/summary.js";
import { getSecret } from "../secrets.js";
import { Trace } from "../utils/trace.js";
import { escapeHtml, truncatePlain } from "../utils/html.js";
import { normalizeHeadline, normalizeNewlines } from "../utils/text.js";
import { findDuplicate, parseEmbedding, SIMILARITY_THRESHOLD } from "../dedup/dedup.js";
import { getPostedRecentArticles } from "../db/articles.js";
import { createPool, ensureSchema, upsertVectors } from "../rag/pgvector.js";
import { completePostingSlot, evaluateCooldown, releasePostingSlot, reservePostingSlot } from "./cooldown.js";
import {
  markArticleSearchIndexed,
  markArticleSearchIndexError,
  markArticleUncertain,
} from "../db/workflow.js";
import {
  claimConfirmedPosting,
  claimForPosting,
  markPendingReview,
  releasePostingClaim,
  getArticleBySlug,
  getChannelState,
  getScoredUnpostedRecent,
  markArticlePosted,
  markArticlePostingFailed,
  updateArticleAIFields,
  updateArticleStatus,
} from "./db.js";
import { sendTelegramMessage, sendTelegramPhoto, type InlineButton } from "../telegram/send.js";
import type { Article, ChannelState } from "../types.js";

const DEFAULT_SUMMARY_PROMPT =
  "You are a news assessor and summarizer. Return JSON with 'headline' and 'summary'.";
const MAX_CAPTION_CHARS = 1024;
const MARK_POSTED_ATTEMPTS = 3;

let schemaReady: Promise<void> | null = null;
function ensureSchemaOnce(pool: ReturnType<typeof createPool>): Promise<void> {
  if (!schemaReady) {
    schemaReady = ensureSchema(pool).catch((err) => {
      schemaReady = null;
      throw err;
    });
  }
  return schemaReady;
}

export interface PosterConfig {
  newsTable: string;
  stateTable: string;
  indexName: string;
  category: string;
  channelId: string;
  deepseekApiUrl: string;
  model: string;
}

export function loadPosterConfig(): PosterConfig {
  return {
    newsTable: requireEnv("NEWS_TABLE"),
    stateTable: requireEnv("STATE_TABLE"),
    indexName: process.env.POSTED_PUBLISHED_AT_INDEX ?? "PostedPublishedAtIndex",
    category: process.env.POSTER_CATEGORY ?? "world",
    channelId: requireEnv("TELEGRAM_CHANNEL_ID"),
    deepseekApiUrl: process.env.DEEPSEEK_API_URL ?? "https://api.deepseek.com/anthropic",
    model: process.env.DEEPSEEK_MODEL ?? "deepseek-flash",
  };
}

export function buildCaption(
  headline: string,
  summary: string,
  channel: ChannelState,
  maxChars = MAX_CAPTION_CHARS,
): string {
  const cleanId = channel.id.replace(/^@/, "");
  const name = escapeHtml(channel.name ?? channel.id);
  const linkTag = `<a href="https://t.me/${cleanId}">${name}</a>`;
  const cleanHeadline = normalizeHeadline(headline);
  const cleanSummary = normalizeNewlines(summary).trim();
  const escHead = escapeHtml(cleanHeadline);
  const prefix = `<b>${escHead}</b>\n\n`;
  const suffix = `\n\n${linkTag}`;
  const room = maxChars - prefix.length - suffix.length;

  let body = "";
  if (room > 0) {
    if (escapeHtml(cleanSummary).length <= room) {
      body = escapeHtml(cleanSummary);
    } else {
      let lo = 0;
      let hi = cleanSummary.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (escapeHtml(truncatePlain(cleanSummary, mid)).length <= room) lo = mid;
        else hi = mid - 1;
      }
      body = escapeHtml(truncatePlain(cleanSummary, Math.max(1, lo)));
    }
  }
  return prefix + body + suffix;
}

export type PosterOutcome =
  | { kind: "empty" }
  | { kind: "skipped"; slug: string; reason: string }
  | { kind: "flagged"; slug: string; duplicateSlug: string; similarity: number }
  | { kind: "posted"; slug: string; messageId: number; score: number }
  | { kind: "uncertain"; slug: string; messageId?: number; error: string }
  | { kind: "dry_run"; slug: string; score: number; caption: string };

export interface PosterOptions {
  dryRun?: boolean;
}

interface Enrichment {
  headline: string;
  summary: string;
  headlineRu: string;
  summaryRu: string;
  embedding: string;
  vector: number[];
}

export async function postUnpostedArticle(
  cfg: PosterConfig,
  category: string = cfg.category,
  options: PosterOptions = {},
): Promise<PosterOutcome> {
  const trace = new Trace("post.article");
  let slug: string | undefined;
  let claimed = false;
  let slotOwner: string | undefined;
  let reservedBypass = false;

  try {
    const candidates = await trace.span("pick", () =>
      getScoredUnpostedRecent(cfg.newsTable, cfg.indexName, category),
    );
    if (candidates.length === 0) {
      trace.emit({ category, outcome: "empty" });
      return { kind: "empty" };
    }
    candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    const channel = await trace.span("channel", () => getChannelState(cfg.stateTable, cfg.channelId));
    let selected: Article | null = null;
    let score = 0;

    for (const candidate of candidates) {
      score = candidate.score ?? 0;
      const decision = evaluateCooldown(channel, score, new Date());
      if (decision.skip) {
        console.log(`Skipping ${candidate.slug} (score ${score}): ${decision.reason}`);
        trace.emit({ category, slug: candidate.slug, score, outcome: "cooldown", reason: decision.reason });
        return { kind: "skipped", slug: candidate.slug, reason: decision.reason };
      }
      if (decision.bypassed) console.log(`Cooldown bypass eligible for ${candidate.slug} (score ${score})`);

      if (options.dryRun) {
        selected = candidate;
        slug = selected.slug;
        claimed = false;
        break;
      }
      const got = await trace.span("claim", () => claimForPosting(cfg.newsTable, candidate.slug));
      if (!got) {
        console.log(`Skipping ${candidate.slug}: already claimed by another invocation`);
        continue;
      }
      selected = candidate;
      slug = selected.slug;
      claimed = true;
      break;
    }

    if (!selected) {
      trace.emit({ category, outcome: "all_claimed" });
      return { kind: "empty" };
    }

    const hasAI = selected.enriched === true || Boolean(selected.headline && selected.embedding);
    if (!hasAI) {
      const enrichment = await trace.span("enrich", () =>
        computeEnrichment(cfg, selected as Article, channel),
      );
      if (!options.dryRun) {
        await updateArticleAIFields(cfg.newsTable, selected.slug, {
          headline: enrichment.headline,
          summary: enrichment.summary,
          headlineRu: enrichment.headlineRu,
          summaryRu: enrichment.summaryRu,
          embedding: enrichment.embedding,
        });
      }
      applyEnrichment(selected, enrichment);
    }

    const vector = parseEmbedding(selected.embedding ?? "");
    if (!vector) throw new Error(`article ${selected.slug} has an invalid embedding`);

    // Dedup against recent posted/confirmed records in DynamoDB using the
    // actual delivery time (postedAt) rather than the source publication date.
    const duplicate = await trace.span("dedup", () =>
      findRecentDuplicateInTable(cfg.newsTable, category, selected as Article, vector, cfg.indexName),
    );

    const caption = buildCaption(
      selected.headline ?? selected.title,
      selected.summary ?? selected.description,
      channel,
    );

    if (duplicate) {
      if (options.dryRun) {
        trace.emit({ category, slug: selected.slug, score, outcome: "dry_run_duplicate", duplicateSlug: duplicate.slug });
        return { kind: "dry_run", slug: selected.slug, score, caption: `DUPLICATE of ${duplicate.slug}: ${caption}` };
      }
      try {
        await trace.span("flag_review", () => flagForReview(cfg, selected as Article, channel, duplicate, caption));
      } catch (err) {
        await releasePostingClaim(cfg.newsTable, selected.slug, "none", "scored").catch(() => {});
        claimed = false;
        throw err;
      }
      trace.emit({
        category,
        slug: selected.slug,
        score,
        outcome: "flagged",
        duplicateSlug: duplicate.slug,
        similarity: duplicate.similarity,
      });
      return { kind: "flagged", slug: selected.slug, duplicateSlug: duplicate.slug, similarity: duplicate.similarity };
    }

    if (options.dryRun) {
      trace.emit({ category, slug: selected.slug, score, outcome: "dry_run", captionChars: caption.length });
      return { kind: "dry_run", slug: selected.slug, score, caption };
    }

    // Reserve the channel slot atomically. This re-checks cooldown/bypass
    // conditions and consumes the hourly bypass before delivery.
    const reservation = await trace.span("slot", () =>
      reservePostingSlot(cfg.stateTable, cfg.channelId, { score }),
    );
    if (!reservation.acquired) {
      await releasePostingClaim(cfg.newsTable, selected.slug, "none", "scored").catch(() => {});
      claimed = false;
      console.log(`Skipping ${selected.slug}: ${reservation.reason}`);
      trace.emit({ category, slug: selected.slug, score, outcome: "slot_unavailable", reason: reservation.reason });
      return { kind: "skipped", slug: selected.slug, reason: reservation.reason };
    }
    slotOwner = reservation.owner;
    reservedBypass = reservation.bypassed;

    const token = await getSecret("/newsbot/telegram-bot-token", "TELEGRAM_BOT_TOKEN");
    // From here on the article must not be marked failed: the message may already be live.
    let msg;
    try {
      msg = await trace.span("send", () => {
        const a = selected as Article;
        return a.thumbnail
          ? sendTelegramPhoto(token, channel.id, a.thumbnail, caption)
          : sendTelegramMessage(token, channel.id, caption);
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await releasePostingSlot(cfg.stateTable, cfg.channelId, slotOwner).catch(() => {});
      slotOwner = undefined;
      if (isUncertainDeliveryError(err)) {
        await markArticleUncertain(cfg.newsTable, selected.slug, { error: message }).catch((e) =>
          console.error(`Failed to mark ${selected.slug} delivery uncertain:`, e),
        );
        claimed = false;
        trace.emit({ category, slug: selected.slug, score, outcome: "uncertain", error: message });
        return { kind: "uncertain", slug: selected.slug, error: message };
      }
      throw err;
    }
    claimed = false;

    try {
      await markPostedWithRetry(cfg.newsTable, selected.slug, msg.message_id);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `CRITICAL: posted ${selected.slug} as message ${msg.message_id} but failed to mark it posted in DynamoDB:`,
        err,
      );
      await markArticleUncertain(cfg.newsTable, selected.slug, {
        messageId: msg.message_id,
        error: `posted as message ${msg.message_id} but failed to finalize in DynamoDB: ${message}`,
      }).catch((e) => console.error(`Failed to mark ${selected.slug} uncertain after finalize failure:`, e));
      await completePostingSlot(cfg.stateTable, cfg.channelId, slotOwner, new Date()).catch((e) =>
        console.error(`Failed to finalize posting slot for ${channel.id}:`, e),
      );
      slotOwner = undefined;
      trace.emit({ category, slug: selected.slug, score, outcome: "uncertain", messageId: msg.message_id, error: message });
      return { kind: "uncertain", slug: selected.slug, messageId: msg.message_id, error: message };
    }

    const completed = await completePostingSlot(cfg.stateTable, cfg.channelId, slotOwner, new Date()).catch(
      (err) => {
        console.error(`Failed to update lastPostedAt for ${channel.id}:`, err);
        return false;
      },
    );
    if (!completed) console.warn(`Posting slot owner mismatch for ${channel.id} after posting ${selected.slug}`);
    slotOwner = undefined;

    await indexPostedArticle(cfg, selected as Article, vector).catch((err) =>
      console.error(`Failed to index posted article ${selected?.slug} in pgvector:`, err),
    );

    trace.emit({
      category,
      slug: selected.slug,
      score,
      outcome: "posted",
      messageId: msg.message_id,
      bypassed: reservedBypass,
    });
    console.log(`Posted ${selected.slug} to ${channel.id} (score ${score}, message ${msg.message_id})`);
    return { kind: "posted", slug: selected.slug, messageId: msg.message_id, score };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    trace.emit({ category, slug, outcome: "error", error: message });
    if (slotOwner) {
      await releasePostingSlot(cfg.stateTable, cfg.channelId, slotOwner).catch(() => {});
      slotOwner = undefined;
    }
    if (claimed && slug) {
      await markArticlePostingFailed(cfg.newsTable, slug).catch((e) =>
        console.error(`Failed to mark ${slug} posting failed:`, e),
      );
    }
    throw err;
  }
}

function isUncertainDeliveryError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  const cause = (err as { cause?: unknown }).cause;
  const causeName = cause instanceof Error ? cause.name : "";
  if (causeName === "AbortError" || causeName === "TimeoutError") return true;
  return /fetch failed|timeout|timed out|socket|network|aborted|ECONNRESET|ETIMEDOUT/i.test(
    `${err.name} ${err.message} ${causeName}`,
  );
}

async function markPostedWithRetry(newsTable: string, slug: string, messageId: number): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= MARK_POSTED_ATTEMPTS; attempt++) {
    try {
      await markArticlePosted(newsTable, slug, messageId);
      return;
    } catch (err) {
      lastErr = err;
      if (err instanceof Error && err.name === "ConditionalCheckFailedException") throw err;
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
  throw lastErr;
}

async function computeEnrichment(
  cfg: PosterConfig,
  article: Article,
  channel: ChannelState,
): Promise<Enrichment> {
  const client = await createDeepSeekClient(cfg.deepseekApiUrl);
  const prompt = channel.prompt?.trim() || DEFAULT_SUMMARY_PROMPT;
  const summary = await summarizeArticle({ client, model: cfg.model, article, systemPrompt: prompt });

  const openai = await createEmbeddingClient();
  const [vector] = await embedTexts(openai, [embeddingTextFor(summary)]);
  return {
    headline: summary.headline,
    summary: summary.summary,
    headlineRu: summary.headlineRu,
    summaryRu: summary.summaryRu,
    embedding: JSON.stringify(vector),
    vector,
  };
}

function applyEnrichment(article: Article, enrichment: Enrichment): void {
  article.headline = enrichment.headline;
  article.summary = enrichment.summary;
  article.headlineRu = enrichment.headlineRu;
  article.summaryRu = enrichment.summaryRu;
  article.embedding = enrichment.embedding;
}

async function flagForReview(
  cfg: PosterConfig,
  article: Article,
  channel: ChannelState,
  duplicate: { slug: string; similarity: number; link?: string; messageId?: number },
  caption: string,
): Promise<void> {
  const token = await getSecret("/newsbot/admin-bot-token", "ADMIN_BOT_TOKEN");
  const adminChatId = await getSecret("/newsbot/chat-id", "CHAT_ID");
  const duplicateLink = duplicate.messageId
    ? `https://t.me/${channel.id.replace(/^@/, "")}/${duplicate.messageId}`
    : duplicate.link ?? "n/a";
  const reviewCaption =
    `⚠️ Similar to posted article ${duplicate.slug} (${duplicate.similarity.toFixed(2)})\n` +
    `Check here: ${duplicateLink}\n\n${caption}`;
  const keyboard: InlineButton[][] = [
    [
      { text: "✅ Confirm", callback_data: `confirm:${article.slug}` },
      { text: "❌ Reject", callback_data: `reject:${article.slug}` },
    ],
  ];

  const msg = article.thumbnail
    ? await sendTelegramPhoto(token, adminChatId, article.thumbnail, reviewCaption, { keyboard })
    : await sendTelegramMessage(token, adminChatId, reviewCaption, { keyboard });
  await markPendingReview(cfg.newsTable, article.slug);
  console.log(`Flagged ${article.slug} for review (message ${msg.message_id}, duplicate ${duplicate.slug})`);
}

export async function postConfirmedArticle(cfg: PosterConfig, slug: string): Promise<void> {
  const article = await getArticleBySlug(cfg.newsTable, slug);
  if (!article) throw new Error(`article not found: ${slug}`);
  if (article.messageId && article.messageId > 0) {
    console.log(`Article ${slug} already has messageId ${article.messageId}, skipping`);
    return;
  }

  // Manual approvals bypass the scheduled cooldown/bypass window, but still
  // use the per-channel posting slot so no two sends can overlap. The slot is
  // serialized with scheduled posts and manual approvals update lastPostedAt.
  const reservation = await reservePostingSlot(cfg.stateTable, cfg.channelId, {
    score: article.score ?? 0,
    manual: true,
  });
  if (!reservation.acquired) {
    console.log(`Article ${slug} queued for retry: ${reservation.reason}`);
    return;
  }
  const slotOwner = reservation.owner;

  const got = await claimConfirmedPosting(cfg.newsTable, slug);
  if (!got) {
    await releasePostingSlot(cfg.stateTable, cfg.channelId, slotOwner).catch(() => {});
    console.log(`Article ${slug} is already being posted or already posted, skipping`);
    return;
  }
  const channel = await getChannelState(cfg.stateTable, cfg.channelId);
  const token = await getSecret("/newsbot/telegram-bot-token", "TELEGRAM_BOT_TOKEN");
  const caption = buildCaption(
    article.headline ?? article.title,
    article.summary ?? article.description,
    channel,
  );
  let msg;
  try {
    msg = article.thumbnail
      ? await sendTelegramPhoto(token, channel.id, article.thumbnail, caption)
      : await sendTelegramMessage(token, channel.id, caption);
  } catch (err) {
    await releasePostingSlot(cfg.stateTable, cfg.channelId, slotOwner).catch(() => {});
    const message = err instanceof Error ? err.message : String(err);
    if (isUncertainDeliveryError(err)) {
      await markArticleUncertain(cfg.newsTable, slug, { error: message }).catch((e) =>
        console.error(`Failed to mark ${slug} delivery uncertain:`, e),
      );
      throw err;
    }
    await markArticlePostingFailed(cfg.newsTable, slug).catch(() => {});
    await updateArticleStatus(cfg.newsTable, slug, "sent_confirm_failed").catch((e) =>
      console.error(`Failed to mark ${slug} sent_confirm_failed:`, e),
    );
    throw err;
  }
  // Message is live: never mark the article failed from here on.
  try {
    await markPostedWithRetry(cfg.newsTable, article.slug, msg.message_id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `CRITICAL: posted confirmed ${slug} as message ${msg.message_id} but failed to mark it posted in DynamoDB:`,
      err,
    );
    await markArticleUncertain(cfg.newsTable, slug, {
      messageId: msg.message_id,
      error: `posted as message ${msg.message_id} but failed to finalize in DynamoDB: ${message}`,
    }).catch((e) => console.error(`Failed to mark ${slug} uncertain after finalize failure:`, e));
    await completePostingSlot(cfg.stateTable, cfg.channelId, slotOwner, new Date()).catch((e) =>
      console.error(`Failed to finalize posting slot for ${channel.id}:`, e),
    );
    return;
  }
  await completePostingSlot(cfg.stateTable, cfg.channelId, slotOwner, new Date()).catch((err) =>
    console.error(`Failed to update lastPostedAt for ${channel.id}:`, err),
  );
  const vector = parseEmbedding(article.embedding ?? "");
  if (vector) {
    await indexPostedArticle(cfg, article, vector).catch((err) =>
      console.error(`Failed to index confirmed article ${slug} in pgvector:`, err),
    );
  } else {
    await markArticleSearchIndexError(cfg.newsTable, slug, "article has no valid embedding").catch(() => {});
    console.warn(`Confirmed article ${slug} has no valid embedding; skipping pgvector index`);
  }
  console.log(`Posted confirmed article ${slug} (message ${msg.message_id})`);
}

async function findRecentDuplicateInTable(
  newsTable: string,
  category: string,
  article: Article,
  vector: number[],
  indexName: string,
): Promise<{
  slug: string;
  title: string;
  link?: string;
  messageId?: number;
  publishedAt: string;
  similarity: number;
} | null> {
  const posted = await getPostedRecentArticles(newsTable, category, undefined, indexName);
  const candidates = posted
    .filter((candidate) => candidate.slug !== article.slug)
    .flatMap((candidate) =>
      typeof candidate.embedding === "string" ? [{ ...candidate, embedding: candidate.embedding }] : [],
    );
  const match = findDuplicate(vector, candidates, SIMILARITY_THRESHOLD);
  if (!match) return null;
  return {
    slug: match.article.slug,
    title: match.article.title ?? match.article.headline ?? "",
    link: match.article.link,
    messageId: match.article.messageId,
    publishedAt: match.article.publishedAt ?? "",
    similarity: match.similarity,
  };
}

export async function indexPostedArticle(cfg: PosterConfig, article: Article, vector: number[]): Promise<void> {
  const pool = createPool();
  try {
    await ensureSchemaOnce(pool);
    await upsertVectors(pool, [
      {
        slug: article.slug,
        category: article.category ?? cfg.category,
        status: "confirmed",
        publishedAt: article.publishedAt,
        title: article.headline ?? article.title,
        description: article.description ?? null,
        link: article.link,
        embedding: vector,
      },
    ]);
    await markArticleSearchIndexed(cfg.newsTable, article.slug).catch((err) =>
      console.warn(`Failed to mark ${article.slug} search-indexed in DynamoDB:`, err),
    );
  } catch (err) {
    await markArticleSearchIndexError(
      cfg.newsTable,
      article.slug,
      err instanceof Error ? err.message : String(err),
    ).catch(() => {});
    throw err;
  } finally {
    await pool.end().catch(() => {});
  }
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export async function posterHandler(options: PosterOptions = {}): Promise<PosterOutcome> {
  const cfg = loadPosterConfig();
  const outcome = await postUnpostedArticle(cfg, cfg.category, options);
  if (outcome.kind === "empty") console.log(`No scored unposted ${cfg.category} article`);
  return outcome;
}
