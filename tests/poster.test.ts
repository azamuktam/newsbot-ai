import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/secrets.js", () => ({ getSecret: vi.fn().mockResolvedValue("token") }));
vi.mock("../src/ai/client.js", () => ({ createDeepSeekClient: vi.fn().mockResolvedValue({}) }));
vi.mock("../src/ai/embeddings.js", () => ({
  createEmbeddingClient: vi.fn().mockResolvedValue({}),
  embedTexts: vi.fn().mockResolvedValue([[0.1, 0.2]]),
  embeddingTextFor: vi.fn().mockReturnValue("text"),
}));
vi.mock("../src/ai/summary.js", () => ({ summarizeArticle: vi.fn() }));
vi.mock("../src/db/articles.js", () => ({ getPostedRecentArticles: vi.fn() }));
vi.mock("../src/rag/pgvector.js", () => ({
  createPool: vi.fn(() => ({ query: vi.fn(), end: vi.fn().mockResolvedValue(undefined) })),
  ensureSchema: vi.fn().mockResolvedValue(undefined),
  upsertVectors: vi.fn().mockResolvedValue(1),
}));
vi.mock("../src/db/state.js", () => ({
  recordCooldownBypass: vi.fn().mockResolvedValue(undefined),
  getChannel: vi.fn(),
}));
vi.mock("../src/poster/cooldown.js", () => ({
  evaluateCooldown: vi.fn(),
  decidePost: vi.fn(),
  reservePostingSlot: vi.fn(),
  completePostingSlot: vi.fn(),
  releasePostingSlot: vi.fn(),
}));
vi.mock("../src/db/workflow.js", () => ({
  markArticleUncertain: vi.fn(),
  markArticleSearchIndexed: vi.fn(),
  markArticleSearchIndexError: vi.fn(),
}));
vi.mock("../src/poster/db.js", () => ({
  claimConfirmedPosting: vi.fn(),
  claimForPosting: vi.fn(),
  markPendingReview: vi.fn(),
  releasePostingClaim: vi.fn(),
  setArticleApproval: vi.fn(),
  getArticleBySlug: vi.fn(),
  getChannelState: vi.fn(),
  getScoredUnpostedRecent: vi.fn(),
  markArticlePosted: vi.fn(),
  markArticlePostingFailed: vi.fn(),
  updateArticleAIFields: vi.fn(),
  updateArticleStatus: vi.fn(),
  updateLastPostedAt: vi.fn(),
}));
vi.mock("../src/telegram/send.js", () => ({
  sendTelegramMessage: vi.fn(),
  sendTelegramPhoto: vi.fn(),
}));

import { postConfirmedArticle, postUnpostedArticle, type PosterConfig } from "../src/poster/poster.js";
import { getSecret } from "../src/secrets.js";
import { summarizeArticle } from "../src/ai/summary.js";
import { getPostedRecentArticles } from "../src/db/articles.js";
import { upsertVectors } from "../src/rag/pgvector.js";
import { evaluateCooldown, reservePostingSlot, completePostingSlot, releasePostingSlot } from "../src/poster/cooldown.js";
import { markArticleSearchIndexed, markArticleSearchIndexError, markArticleUncertain } from "../src/db/workflow.js";
import {
  claimConfirmedPosting,
  claimForPosting,
  getArticleBySlug,
  getChannelState,
  markPendingReview,
  releasePostingClaim,
  getScoredUnpostedRecent,
  markArticlePosted,
  markArticlePostingFailed,
  updateArticleAIFields,
  updateArticleStatus,
} from "../src/poster/db.js";
import { sendTelegramMessage } from "../src/telegram/send.js";

const cfg: PosterConfig = {
  newsTable: "NewsbotData",
  stateTable: "NewsbotState",
  indexName: "PostedPublishedAtIndex",
  category: "world",
  channelId: "@acta_world_news",
  deepseekApiUrl: "https://api.deepseek.com/anthropic",
  model: "deepseek-flash",
};

const article = {
  slug: "aaaaaaaaaaaa",
  title: "Title",
  description: "Description",
  link: "https://example.com",
  posted: "draft",
  status: "scored",
  publishedAt: "2026-01-01T00:00:00Z",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  thumbnail: "",
  source: "BBC",
  category: "world",
  headline: "Headline",
  summary: "Summary",
  score: 60,
  embedding: "[0.1,0.2]",
} as const;

describe("postUnpostedArticle state transitions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSecret).mockResolvedValue("token");
    vi.mocked(getScoredUnpostedRecent).mockResolvedValue([{ ...article }] as never);
    vi.mocked(getChannelState).mockResolvedValue({ id: "@acta_world_news", name: "World" } as never);
    vi.mocked(evaluateCooldown).mockReturnValue({ skip: false, bypassed: false, reason: "ok" });
    vi.mocked(reservePostingSlot).mockResolvedValue({
      acquired: true,
      owner: "slot-1",
      bypassed: false,
      reason: "ok",
    });
    vi.mocked(completePostingSlot).mockResolvedValue(true);
    vi.mocked(releasePostingSlot).mockResolvedValue(true);
    vi.mocked(claimForPosting).mockResolvedValue(true);
    vi.mocked(getPostedRecentArticles).mockResolvedValue([]);
    vi.mocked(upsertVectors).mockResolvedValue(1);
    vi.mocked(sendTelegramMessage).mockResolvedValue({ message_id: 42 });
    vi.mocked(markArticlePosted).mockResolvedValue(undefined);
    vi.mocked(markArticlePostingFailed).mockResolvedValue(undefined);
    vi.mocked(updateArticleStatus).mockResolvedValue(undefined);
    vi.mocked(markPendingReview).mockResolvedValue(undefined);
    vi.mocked(releasePostingClaim).mockResolvedValue(undefined);
    vi.mocked(markArticleSearchIndexed).mockResolvedValue(undefined);
    vi.mocked(markArticleSearchIndexError).mockResolvedValue(undefined);
    vi.mocked(markArticleUncertain).mockResolvedValue(undefined);
    vi.mocked(claimConfirmedPosting).mockResolvedValue(true);
  });

  it("posts, marks posted, finalizes the slot and indexes on the happy path", async () => {
    const out = await postUnpostedArticle(cfg, "world");
    expect(out).toEqual({ kind: "posted", slug: "aaaaaaaaaaaa", messageId: 42, score: 60 });
    expect(markArticlePosted).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", 42);
    expect(completePostingSlot).toHaveBeenCalledWith("NewsbotState", "@acta_world_news", "slot-1", expect.any(Date));
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
  });

  it("marks posting failed on definite Telegram failure and releases the slot", async () => {
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("Telegram sendMessage failed (400): bad"));
    await expect(postUnpostedArticle(cfg, "world")).rejects.toThrow("bad");
    expect(releasePostingSlot).toHaveBeenCalledWith("NewsbotState", "@acta_world_news", "slot-1");
    expect(markArticlePostingFailed).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa");
  });

  it("marks delivery uncertain on a network timeout instead of failed", async () => {
    const timeout = Object.assign(new TypeError("fetch failed"), { cause: new Error("timeout") });
    timeout.cause.name = "TimeoutError";
    vi.mocked(sendTelegramMessage).mockRejectedValue(timeout);
    const out = await postUnpostedArticle(cfg, "world");
    expect(out).toMatchObject({ kind: "uncertain", slug: "aaaaaaaaaaaa" });
    expect(markArticleUncertain).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", expect.objectContaining({ error: expect.stringContaining("fetch failed") }));
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
    expect(releasePostingSlot).toHaveBeenCalled();
  });

  it("reports uncertain and does not fail when marking posted fails after a successful send", async () => {
    vi.mocked(markArticlePosted).mockRejectedValue(new Error("ddb down"));
    const out = await postUnpostedArticle(cfg, "world");
    expect(out).toMatchObject({ kind: "uncertain", slug: "aaaaaaaaaaaa", messageId: 42 });
    expect(markArticleUncertain).toHaveBeenCalledWith(
      "NewsbotData",
      "aaaaaaaaaaaa",
      expect.objectContaining({ messageId: 42 }),
    );
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
    expect(completePostingSlot).toHaveBeenCalled();
  });

  it("flags duplicates from recent posted DynamoDB rows for review and does not post", async () => {
    vi.mocked(getPostedRecentArticles).mockResolvedValue([
      {
        slug: "bbbbbbbbbbbb",
        title: "Old",
        link: "https://example.com/old",
        publishedAt: "2026-01-01T00:00:00Z",
        messageId: 7,
        embedding: "[0.1,0.2]",
      },
    ]);
    const out = await postUnpostedArticle(cfg, "world");
    expect(out).toMatchObject({ kind: "flagged", duplicateSlug: "bbbbbbbbbbbb" });
    expect(markPendingReview).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa");
    expect(sendTelegramMessage).toHaveBeenCalledOnce();
    expect(markArticlePosted).not.toHaveBeenCalled();
    expect(reservePostingSlot).not.toHaveBeenCalled();
  });

  it("does not flag dissimilar or malformed posted rows", async () => {
    vi.mocked(getPostedRecentArticles).mockResolvedValue([
      {
        slug: "cccccccccccc",
        title: "Unrelated",
        publishedAt: "2026-01-01T00:00:00Z",
        embedding: "[1,0]",
      },
      {
        slug: "dddddddddddd",
        title: "No embedding",
        publishedAt: "2026-01-01T00:00:00Z",
      },
    ]);
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("posted");
  });

  it("uses the admin bot token for duplicate review messages", async () => {
    vi.mocked(getPostedRecentArticles).mockResolvedValue([
      {
        slug: "bbbbbbbbbbbb",
        title: "Old",
        publishedAt: "2026-01-01T00:00:00Z",
        embedding: "[0.1,0.2]",
      },
    ]);
    await postUnpostedArticle(cfg, "world");
    expect(getSecret).toHaveBeenCalledWith("/newsbot/admin-bot-token", "ADMIN_BOT_TOKEN");
  });

  it("skips when another invocation already claimed the article", async () => {
    vi.mocked(claimForPosting).mockResolvedValue(false);
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("empty");
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  it("respects cooldown skip", async () => {
    vi.mocked(evaluateCooldown).mockReturnValue({ skip: true, bypassed: false, reason: "cooldown" });
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("skipped");
    expect(claimForPosting).not.toHaveBeenCalled();
    expect(reservePostingSlot).not.toHaveBeenCalled();
  });

  it("reserves the bypass atomically at send time and records it in the reservation", async () => {
    vi.mocked(getScoredUnpostedRecent).mockResolvedValue([{ ...article, score: 90 }] as never);
    vi.mocked(evaluateCooldown).mockReturnValue({ skip: false, bypassed: true, reason: "bypass" });
    vi.mocked(reservePostingSlot).mockResolvedValue({
      acquired: true,
      owner: "slot-2",
      bypassed: true,
      reason: "bypass",
    });
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("posted");
    expect(reservePostingSlot).toHaveBeenCalledWith(
      "NewsbotState",
      "@acta_world_news",
      expect.objectContaining({ score: 90 }),
    );
    expect(completePostingSlot).toHaveBeenCalledWith("NewsbotState", "@acta_world_news", "slot-2", expect.any(Date));
  });

  it("releases the article claim and skips when another invocation holds the slot", async () => {
    vi.mocked(reservePostingSlot).mockResolvedValue({
      acquired: false,
      owner: "slot-x",
      bypassed: false,
      reason: "slot busy",
    });
    const out = await postUnpostedArticle(cfg, "world");
    expect(out).toMatchObject({ kind: "skipped", slug: "aaaaaaaaaaaa" });
    expect(releasePostingClaim).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", "none", "scored");
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  it("releases posting claim to draft on review send failure", async () => {
    vi.mocked(getPostedRecentArticles).mockResolvedValue([
      {
        slug: "bbbbbbbbbbbb",
        title: "Old",
        publishedAt: "2026-01-01T00:00:00Z",
        embedding: "[0.1,0.2]",
      },
    ]);
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("review send failed"));
    await expect(postUnpostedArticle(cfg, "world")).rejects.toThrow("review send failed");
    expect(releasePostingClaim).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", "none", "scored");
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
  });

  it("does not record bypass after the post; consumption is atomic before send", async () => {
    vi.mocked(getScoredUnpostedRecent).mockResolvedValue([{ ...article, score: 90 }] as never);
    vi.mocked(evaluateCooldown).mockReturnValue({ skip: false, bypassed: true, reason: "bypass" });
    vi.mocked(reservePostingSlot).mockResolvedValue({
      acquired: true,
      owner: "slot-2",
      bypassed: true,
      reason: "bypass",
    });
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("telegram down"));
    await expect(postUnpostedArticle(cfg, "world")).rejects.toThrow("telegram down");
    expect(reservePostingSlot).toHaveBeenCalledOnce();
    expect(releasePostingSlot).toHaveBeenCalledWith("NewsbotState", "@acta_world_news", "slot-2");
  });

  it("indexes the posted article in pgvector and marks it search-indexed", async () => {
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("posted");
    expect(upsertVectors).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        slug: "aaaaaaaaaaaa",
        category: "world",
        status: "confirmed",
        title: "Headline",
        link: "https://example.com",
        embedding: [0.1, 0.2],
      }),
    ]);
    expect(markArticleSearchIndexed).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa");
  });

  it("does not fail the post when pgvector indexing fails after send", async () => {
    vi.mocked(upsertVectors).mockRejectedValue(new Error("aurora down"));
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("posted");
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
    expect(markArticleSearchIndexError).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", "aurora down");
  });

  it("dry-run computes enrichment in memory without writing article state", async () => {
    const unenriched = {
      ...article,
      headline: undefined,
      summary: undefined,
      embedding: undefined,
      enriched: false,
    };
    vi.mocked(getScoredUnpostedRecent).mockResolvedValue([unenriched] as never);
    vi.mocked(summarizeArticle).mockResolvedValue({
      headline: "New head",
      summary: "New summary",
      headlineRu: "Ру",
      summaryRu: "Рус",
    });
    const out = await postUnpostedArticle(cfg, "world", { dryRun: true });
    expect(out.kind).toBe("dry_run");
    expect(updateArticleAIFields).not.toHaveBeenCalled();
    expect(claimForPosting).not.toHaveBeenCalled();
    expect(reservePostingSlot).not.toHaveBeenCalled();
    expect(upsertVectors).not.toHaveBeenCalled();
  });
});

describe("postConfirmedArticle failure handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSecret).mockResolvedValue("token");
    vi.mocked(getArticleBySlug).mockResolvedValue({
      ...article,
      status: "confirmed",
      approval: "approved",
    } as never);
    vi.mocked(getChannelState).mockResolvedValue({ id: "@acta_world_news", name: "World" } as never);
    vi.mocked(reservePostingSlot).mockResolvedValue({
      acquired: true,
      owner: "manual-1",
      bypassed: false,
      reason: "manual approval",
    });
    vi.mocked(releasePostingSlot).mockResolvedValue(true);
    vi.mocked(completePostingSlot).mockResolvedValue(true);
    vi.mocked(claimConfirmedPosting).mockResolvedValue(true);
    vi.mocked(upsertVectors).mockResolvedValue(1);
    vi.mocked(sendTelegramMessage).mockResolvedValue({ message_id: 99 });
    vi.mocked(markArticlePosted).mockResolvedValue(undefined);
    vi.mocked(markArticlePostingFailed).mockResolvedValue(undefined);
    vi.mocked(updateArticleStatus).mockResolvedValue(undefined);
    vi.mocked(markArticleUncertain).mockResolvedValue(undefined);
    vi.mocked(markArticleSearchIndexed).mockResolvedValue(undefined);
  });

  it("treats manual approvals as an explicit slot reservation without consuming bypass", async () => {
    await postConfirmedArticle(cfg, "aaaaaaaaaaaa");
    expect(reservePostingSlot).toHaveBeenCalledWith(
      "NewsbotState",
      "@acta_world_news",
      expect.objectContaining({ manual: true }),
    );
  });

  it("marks failed when the Telegram send itself fails", async () => {
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("tg down"));
    await expect(postConfirmedArticle(cfg, "aaaaaaaaaaaa")).rejects.toThrow("tg down");
    expect(releasePostingSlot).toHaveBeenCalledWith("NewsbotState", "@acta_world_news", "manual-1");
    expect(markArticlePostingFailed).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa");
    expect(updateArticleStatus).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", "sent_confirm_failed");
  });

  it("marks uncertain on a network timeout during confirmed send", async () => {
    const err = Object.assign(new TypeError("fetch failed"), { cause: new Error("aborted") });
    err.cause.name = "AbortError";
    vi.mocked(sendTelegramMessage).mockRejectedValue(err);
    await expect(postConfirmedArticle(cfg, "aaaaaaaaaaaa")).rejects.toThrow("fetch failed");
    expect(markArticleUncertain).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", expect.any(Object));
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
  });

  it("reports uncertain and does not mark failed when only bookkeeping fails after a successful send", async () => {
    vi.mocked(markArticlePosted).mockRejectedValue(new Error("ddb down"));
    await expect(postConfirmedArticle(cfg, "aaaaaaaaaaaa")).resolves.toBeUndefined();
    expect(markArticleUncertain).toHaveBeenCalledWith(
      "NewsbotData",
      "aaaaaaaaaaaa",
      expect.objectContaining({ messageId: 99 }),
    );
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
    expect(updateArticleStatus).not.toHaveBeenCalled();
  });

  it("returns without posting when the claim is lost (double click)", async () => {
    vi.mocked(claimConfirmedPosting).mockResolvedValue(false);
    await postConfirmedArticle(cfg, "aaaaaaaaaaaa");
    expect(releasePostingSlot).toHaveBeenCalled();
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  it("leaves the queued approval for retry when the channel slot is busy", async () => {
    vi.mocked(reservePostingSlot).mockResolvedValue({
      acquired: false,
      owner: "x",
      bypassed: false,
      reason: "slot busy",
    });
    await postConfirmedArticle(cfg, "aaaaaaaaaaaa");
    expect(claimConfirmedPosting).not.toHaveBeenCalled();
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });

  it("indexes a confirmed post in pgvector after sending", async () => {
    await postConfirmedArticle(cfg, "aaaaaaaaaaaa");
    expect(upsertVectors).toHaveBeenCalledWith(expect.anything(), [
      expect.objectContaining({
        slug: "aaaaaaaaaaaa",
        status: "confirmed",
        embedding: [0.1, 0.2],
      }),
    ]);
    expect(completePostingSlot).toHaveBeenCalledWith("NewsbotState", "@acta_world_news", "manual-1", expect.any(Date));
  });
});
