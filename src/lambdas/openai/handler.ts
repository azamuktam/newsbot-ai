import { createDeepSeekClient } from "../../ai/client.js";
import { scoreArticle } from "../../ai/score.js";
import { loadConfig } from "../../config.js";
import { claimDraftForScoring, getUnscoredDrafts, markScoreFailed, updateScoreAndDescription } from "../../db/articles.js";
import { getChannel } from "../../db/state.js";
import { estimateCost, formatCost, formatUsage } from "../../ai/cost.js";
import { Trace } from "../../utils/trace.js";
import { promptHash, SCHEMA_VERSION } from "../../version.js";

// Also the concurrency limit: at most three articles are scored at once.
const PER_CATEGORY_LIMIT = 3;
const DEFAULT_SCORE_PROMPT =
  "You are a world news assessor. Rate how important this news is for a general world audience.";

export const handler = async (): Promise<void> => {
  const cfg = loadConfig();
  const client = await createDeepSeekClient(cfg.deepseekApiUrl);

  const channel = await getChannel(cfg.stateTable, cfg.channelId);
  const systemPrompt = channel.score_prompt?.trim() || DEFAULT_SCORE_PROMPT;
  const scoringPromptHash = promptHash(systemPrompt);

  const articles = await getUnscoredDrafts(cfg.newsTable, cfg.indexName, cfg.category, PER_CATEGORY_LIMIT);
  if (articles.length === 0) {
    console.log(`No unscored ${cfg.category} articles`);
    return;
  }
  const oldest = articles[0];
  const oldestAgeHours = oldest?.publishedAt
    ? Math.max(0, (Date.now() - Date.parse(oldest.publishedAt)) / 3_600_000)
    : null;
  console.log(
    `Scoring ${articles.length} ${cfg.category} draft(s); oldest=${oldest.slug}` +
      (oldestAgeHours !== null ? ` age=${oldestAgeHours.toFixed(1)}h` : ""),
  );
  if (oldestAgeHours !== null && oldestAgeHours >= 18) {
    console.warn(`Oldest draft ${oldest.slug} is ${oldestAgeHours.toFixed(1)}h old; backlog approaching 24h expiry`);
  }

  const claimed = [];
  for (const article of articles) {
    if (await claimDraftForScoring(cfg.newsTable, article.slug)) claimed.push(article);
    else console.log(`Skipping ${article.slug}: already claimed`);
  }
  if (claimed.length === 0) return;

  const results = await Promise.allSettled(
    claimed.map(async (article) => {
      const trace = new Trace("score.article");
      try {
        const { score, content, usage } = await trace.span("scoreArticle", () =>
          scoreArticle({ client, model: cfg.model, article, systemPrompt }),
        );
        await updateScoreAndDescription(cfg.newsTable, article.slug, content, score, {
          model: cfg.model,
          promptHash: scoringPromptHash,
        });
        const cost = formatCost(estimateCost(cfg.model, usage));
        console.log(`Scored ${article.slug} (${score}) ${formatUsage(usage)} cost=${cost}`);
        trace.emit({ slug: article.slug, score, model: cfg.model, promptHash: scoringPromptHash, schemaVersion: SCHEMA_VERSION, usage, costUsd: estimateCost(cfg.model, usage) });
      } catch (err) {
        trace.emit({ slug: article.slug, outcome: "error", error: err instanceof Error ? err.message : String(err) });
        throw err;
      }
    }),
  );

  for (const [i, result] of results.entries()) {
    if (result.status !== "rejected") continue
    const article = claimed[i];
    const message = result.reason instanceof Error ? result.reason.message : String(result.reason);
    console.error(`Scoring failed for ${article.slug}:`, result.reason);
    await markScoreFailed(cfg.newsTable, article.slug, message);
  }
};
