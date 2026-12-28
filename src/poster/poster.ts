import { createDeepSeekClient } from "../ai/client.js";
import { createEmbeddingClient, embedTexts, embeddingTextFor } from "../ai/embeddings.js";
import { summarizeArticle } from "../ai/summary.js";
import { getSecret } from "../secrets.js";
import { Trace } from "../utils/trace.js";
import { escapeHtml, truncatePlain } from "../utils/html.js";
import { parseEmbedding } from "../dedup/dedup.js";
import { findRecentDuplicate } from "../dedup/pgDedup.js";
import { createPool, ensureSchema } from "../rag/pgvector.js";
import { recordCooldownBypass } from "../db/state.js";
import { decidePost } from "./cooldown.js";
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
  updateLastPostedAt,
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
  const escHead = escapeHtml(headline);
  const prefix = `<b>${escHead}</b>\n\n`;
  const suffix = `\n\n${linkTag}`;
  const room = maxChars - prefix.length - suffix.length;

  let body = "";
  if (room > 0) {
    if (escapeHtml(summary).length <= room) {
      body = escapeHtml(summary);
    } else {
      let lo = 0;
      let hi = summary.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (escapeHtml(truncatePlain(summary, mid)).length <= room) lo = mid;
        else hi = mid - 1;
      }
      body = escapeHtml(truncatePlain(summary, Math.max(1, lo)));
    }
  }
  return prefix + body + suffix;
}

export type PosterOutcome =
  | { kind: "empty" }
  | { kind: "skipped"; slug: string; reason: string }
  | { kind: "flagged"; slug: string; duplicateSlug: string; similarity: number }
  | { kind: "posted"; slug: string; messageId: number; score: number }
  | { kind: "dry_run"; slug: string; score: number; caption: string };

export interface PosterOptions {
  dryRun?: boolean;
}

export async function postUnpostedArticle(
  cfg: PosterConfig,
  category: string = cfg.category,
  options: PosterOptions = {},
): Promise<PosterOutcome> {
  const trace = new Trace("post.article");
  let slug: string | undefined;
  let claimed = false;
  let bypassed = false;

  try {
    const candidates = await trace.span("pick", () =>
      getScoredUnpostedRecent(cfg.newsTable, cfg.indexName, category),
    );
    if (candidates.length === 0) {
      trace.emit({ category, outcome: "empty" });
      return { kind: "empty" };
    }
    candidates.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));

    let selected: Article | null = null;
    let score = 0;

    for (const candidate of candidates) {
      score = candidate.score ?? 0;
      const channel = await trace.span("channel", () => getChannelState(cfg.stateTable, cfg.channelId));
      const decision = await decidePost(cfg.stateTable, cfg.channelId, score);
      if (decision.skip) {
        console.log(`Skipping ${candidate.slug} (score ${score}): ${decision.reason}`);
        trace.emit({ category, slug: candidate.slug, score, outcome: "cooldown", reason: decision.reason });
        return { kind: "skipped", slug: candidate.slug, reason: decision.reason };
      }
      if (decision.bypassed) console.log(`Cooldown bypass eligible for ${candidate.slug} (score ${score})`);
      bypassed = decision.bypassed;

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

    const channel = await getChannelState(cfg.stateTable, cfg.channelId);

    const hasAI = selected.enriched === true || Boolean(selected.headline && selected.embedding);
    if (!hasAI) {
      await trace.span("enrich", () => enrichArticle(cfg, selected as Article, channel));
    }

    const vector = parseEmbedding(selected.embedding ?? "");
    if (!vector) throw new Error(`article ${selected.slug} has an invalid embedding`);

    const pool = createPool();
    let duplicate;
    try {
      await ensureSchemaOnce(pool);
      duplicate = await trace.span("dedup", () =>
        findRecentDuplicate(pool, vector, category, { excludeSlug: selected?.slug }),
      );
    } finally {
      await pool.end().catch(() => {});
    }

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

    const token = await getSecret("/newsbot/telegram-bot-token", "TELEGRAM_BOT_TOKEN");
    // From here on the article must not be marked failed: the message may already be live.
    const msg = await trace.span("send", () => {
      const a = selected as Article;
      return a.thumbnail
        ? sendTelegramPhoto(token, channel.id, a.thumbnail, caption)
        : sendTelegramMessage(token, channel.id, caption);
    });
    claimed = false;

    try {
      await markPostedWithRetry(cfg.newsTable, selected.slug, msg.message_id);
    } catch (err) {
      console.error(
        `CRITICAL: posted ${selected.slug} as message ${msg.message_id} but failed to mark it posted in DynamoDB:`,
        err,
      );
    }
    await updateLastPostedAt(cfg.stateTable, channel.id, new Date()).catch((err) =>
      console.error(`Failed to update lastPostedAt for ${channel.id}:`, err),
    );
    if (bypassed) {
      await recordCooldownBypass(cfg.stateTable, channel.id, new Date()).catch((err) =>
        console.error(`Failed to record cooldown bypass for ${channel.id}:`, err),
      );
    }

    trace.emit({
      category,
      slug: selected.slug,
      score,
      outcome: "posted",
      messageId: msg.message_id,
      bypassed,
    });
    console.log(`Posted ${selected.slug} to ${channel.id} (score ${score}, message ${msg.message_id})`);
    return { kind: "posted", slug: selected.slug, messageId: msg.message_id, score };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    trace.emit({ category, slug, outcome: "error", error: message });
    if (claimed && slug) {
      await markArticlePostingFailed(cfg.newsTable, slug).catch((e) =>
        console.error(`Failed to mark ${slug} posting failed:`, e),
      );
    }
    throw err;
  }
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

async function enrichArticle(cfg: PosterConfig, article: Article, channel: ChannelState): Promise<void> {
  const client = await createDeepSeekClient(cfg.deepseekApiUrl);
  const prompt = channel.prompt?.trim() || DEFAULT_SUMMARY_PROMPT;
  const summary = await summarizeArticle({ client, model: cfg.model, article, systemPrompt: prompt });

  const openai = await createEmbeddingClient();
  const [vector] = await embedTexts(openai, [embeddingTextFor(summary)]);
  const embedding = JSON.stringify(vector);

  await updateArticleAIFields(cfg.newsTable, article.slug, {
    headline: summary.headline,
    summary: summary.summary,
    headlineRu: summary.headlineRu,
    summaryRu: summary.summaryRu,
    embedding,
  });

  article.headline = summary.headline;
  article.summary = summary.summary;
  article.headlineRu = summary.headlineRu;
  article.summaryRu = summary.summaryRu;
  article.embedding = embedding;
}

async function flagForReview(
  cfg: PosterConfig,
  article: Article,
  _channel: ChannelState,
  duplicate: { slug: string; similarity: number; link?: string },
  caption: string,
): Promise<void> {
  const token = await getSecret("/newsbot/admin-bot-token", "ADMIN_BOT_TOKEN");
  const adminChatId = await getSecret("/newsbot/chat-id", "CHAT_ID");
  const reviewCaption =
    `⚠️ Similar to posted article ${duplicate.slug} (${duplicate.similarity.toFixed(2)})\n` +
    `Check here: ${duplicate.link ?? "n/a"}\n\n${caption}`;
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
  const got = await claimConfirmedPosting(cfg.newsTable, slug);
  if (!got) {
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
    console.error(
      `CRITICAL: posted confirmed ${slug} as message ${msg.message_id} but failed to mark it posted in DynamoDB:`,
      err,
    );
  }
  await updateLastPostedAt(cfg.stateTable, channel.id, new Date()).catch((err) =>
    console.error(`Failed to update lastPostedAt for ${channel.id}:`, err),
  );
  console.log(`Posted confirmed article ${slug} (message ${msg.message_id})`);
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
