import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/secrets.js", () => ({ getSecret: vi.fn().mockResolvedValue("token") }));
vi.mock("../src/ai/client.js", () => ({ createDeepSeekClient: vi.fn().mockResolvedValue({}) }));
vi.mock("../src/ai/embeddings.js", () => ({
  createEmbeddingClient: vi.fn().mockResolvedValue({}),
  embedTexts: vi.fn().mockResolvedValue([[0.1, 0.2]]),
  embeddingTextFor: vi.fn().mockReturnValue("text"),
}));
vi.mock("../src/ai/summary.js", () => ({ summarizeArticle: vi.fn() }));
vi.mock("../src/dedup/pgDedup.js", () => ({ findRecentDuplicate: vi.fn() }));
vi.mock("../src/rag/pgvector.js", () => ({
  createPool: vi.fn(() => ({ query: vi.fn(), end: vi.fn().mockResolvedValue(undefined) })),
  ensureSchema: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../src/db/state.js", () => ({
  recordCooldownBypass: vi.fn().mockResolvedValue(undefined),
  getChannel: vi.fn(),
}));
vi.mock("../src/poster/cooldown.js", () => ({ decidePost: vi.fn() }));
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
import { findRecentDuplicate } from "../src/dedup/pgDedup.js";
import { recordCooldownBypass } from "../src/db/state.js";
import { decidePost } from "../src/poster/cooldown.js";
import {
  claimConfirmedPosting,
  claimForPosting,
  getArticleBySlug,
  getChannelState,
  markPendingReview,
  releasePostingClaim,
  setArticleApproval,
  getScoredUnpostedRecent,
  markArticlePosted,
  markArticlePostingFailed,
  updateArticleStatus,
  updateLastPostedAt,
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
    vi.mocked(decidePost).mockResolvedValue({ skip: false, bypassed: false, reason: "ok" } as never);
    vi.mocked(claimForPosting).mockResolvedValue(true);
    vi.mocked(findRecentDuplicate).mockResolvedValue(null);
    vi.mocked(sendTelegramMessage).mockResolvedValue({ message_id: 42 });
    vi.mocked(markArticlePosted).mockResolvedValue(undefined);
    vi.mocked(updateLastPostedAt).mockResolvedValue(undefined);
    vi.mocked(markArticlePostingFailed).mockResolvedValue(undefined);
    vi.mocked(updateArticleStatus).mockResolvedValue(undefined);
    vi.mocked(setArticleApproval).mockResolvedValue(undefined);
    vi.mocked(markPendingReview).mockResolvedValue(undefined);
    vi.mocked(releasePostingClaim).mockResolvedValue(undefined);
    vi.mocked(claimConfirmedPosting).mockResolvedValue(true);
  });

  it("posts and marks posted on the happy path", async () => {
    const out = await postUnpostedArticle(cfg, "world");
    expect(out).toEqual({ kind: "posted", slug: "aaaaaaaaaaaa", messageId: 42, score: 60 });
    expect(markArticlePosted).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", 42);
    expect(updateLastPostedAt).toHaveBeenCalledOnce();
    expect(recordCooldownBypass).not.toHaveBeenCalled();
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
  });

  it("marks posting failed when Telegram send fails", async () => {
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("boom"));
    await expect(postUnpostedArticle(cfg, "world")).rejects.toThrow("boom");
    expect(markArticlePostingFailed).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa");
    expect(markArticlePosted).not.toHaveBeenCalled();
  });

  it("does not mark failed when marking posted fails after a successful send", async () => {
    vi.mocked(markArticlePosted).mockRejectedValue(new Error("ddb down"));
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("posted");
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
  });

  it("flags duplicates for review and does not post", async () => {
    vi.mocked(findRecentDuplicate).mockResolvedValue({
      slug: "bbbbbbbbbbbb",
      title: "Old",
      link: "https://example.com/old",
      publishedAt: "2026-01-01T00:00:00Z",
      similarity: 0.82,
    });
    const out = await postUnpostedArticle(cfg, "world");
    expect(out).toMatchObject({ kind: "flagged", duplicateSlug: "bbbbbbbbbbbb" });
    expect(markPendingReview).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa");
    expect(sendTelegramMessage).toHaveBeenCalledOnce();
    expect(markArticlePosted).not.toHaveBeenCalled();
    expect(recordCooldownBypass).not.toHaveBeenCalled();
  });

  it("uses the admin bot token for duplicate review messages", async () => {
    vi.mocked(findRecentDuplicate).mockResolvedValue({
      slug: "bbbbbbbbbbbb",
      title: "Old",
      publishedAt: "2026-01-01T00:00:00Z",
      similarity: 0.9,
    });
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
    vi.mocked(decidePost).mockResolvedValue({ skip: true, bypassed: false, reason: "cooldown" } as never);
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("skipped");
    expect(claimForPosting).not.toHaveBeenCalled();
  });

  it("records cooldown bypass only after a successful high-score post", async () => {
    vi.mocked(getScoredUnpostedRecent).mockResolvedValue([{ ...article, score: 90 }] as never);
    vi.mocked(decidePost).mockResolvedValue({ skip: false, bypassed: true, reason: "bypass" } as never);
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("posted");
    expect(recordCooldownBypass).toHaveBeenCalledOnce();
  });

  it("does not record bypass when score > 80 but cooldown had already elapsed", async () => {
    vi.mocked(getScoredUnpostedRecent).mockResolvedValue([{ ...article, score: 90 }] as never);
    vi.mocked(decidePost).mockResolvedValue({ skip: false, bypassed: false, reason: "elapsed" } as never);
    const out = await postUnpostedArticle(cfg, "world");
    expect(out.kind).toBe("posted");
    expect(recordCooldownBypass).not.toHaveBeenCalled();
  });

  it("releases posting claim to draft on review send failure", async () => {
    vi.mocked(findRecentDuplicate).mockResolvedValue({
      slug: "bbbbbbbbbbbb",
      title: "Old",
      publishedAt: "2026-01-01T00:00:00Z",
      similarity: 0.9,
    });
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("review send failed"));
    await expect(postUnpostedArticle(cfg, "world")).rejects.toThrow("review send failed");
    expect(releasePostingClaim).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", "none", "scored");
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
  });

  it("does not record bypass if the high-score post fails", async () => {
    vi.mocked(getScoredUnpostedRecent).mockResolvedValue([{ ...article, score: 90 }] as never);
    vi.mocked(decidePost).mockResolvedValue({ skip: false, bypassed: true, reason: "bypass" } as never);
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("telegram down"));
    await expect(postUnpostedArticle(cfg, "world")).rejects.toThrow("telegram down");
    expect(recordCooldownBypass).not.toHaveBeenCalled();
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
    vi.mocked(claimConfirmedPosting).mockResolvedValue(true);
    vi.mocked(sendTelegramMessage).mockResolvedValue({ message_id: 99 });
    vi.mocked(markArticlePosted).mockResolvedValue(undefined);
    vi.mocked(markArticlePostingFailed).mockResolvedValue(undefined);
    vi.mocked(updateArticleStatus).mockResolvedValue(undefined);
    vi.mocked(updateLastPostedAt).mockResolvedValue(undefined);
  });

  it("marks failed when the Telegram send itself fails", async () => {
    vi.mocked(sendTelegramMessage).mockRejectedValue(new Error("tg down"));
    await expect(postConfirmedArticle(cfg, "aaaaaaaaaaaa")).rejects.toThrow("tg down");
    expect(markArticlePostingFailed).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa");
    expect(updateArticleStatus).toHaveBeenCalledWith("NewsbotData", "aaaaaaaaaaaa", "sent_confirm_failed");
  });

  it("does not mark failed when only bookkeeping fails after a successful send", async () => {
    vi.mocked(markArticlePosted).mockRejectedValue(new Error("ddb down"));
    await expect(postConfirmedArticle(cfg, "aaaaaaaaaaaa")).resolves.toBeUndefined();
    expect(markArticlePostingFailed).not.toHaveBeenCalled();
    expect(updateArticleStatus).not.toHaveBeenCalled();
  });

  it("returns without posting when the claim is lost (double click)", async () => {
    vi.mocked(claimConfirmedPosting).mockResolvedValue(false);
    await postConfirmedArticle(cfg, "aaaaaaaaaaaa");
    expect(sendTelegramMessage).not.toHaveBeenCalled();
  });
});
