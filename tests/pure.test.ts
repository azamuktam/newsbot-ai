import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/db/state.js", () => ({
  getChannel: vi.fn(),
  recordCooldownBypass: vi.fn(),
}));

import { firstNSentences } from "../src/ai/text.js";
import { chunkText } from "../src/ai/chunk.js";
import { reciprocalRankFusion } from "../src/rag/hybrid.js";
import { decidePost, POST_COOLDOWN_MS } from "../src/poster/cooldown.js";
import { buildCaption } from "../src/poster/poster.js";
import { getChannel } from "../src/db/state.js";
import { escapeHtml, truncatePlain } from "../src/utils/html.js";
import { DeadlineError, withDeadline } from "../src/utils/deadline.js";

const getChannelMock = vi.mocked(getChannel);

describe("firstNSentences", () => {
  it("keeps abbreviations and decimals intact", () => {
    const text = "The U.S. economy grew 3.5% in Q3. Dr. Smith said it is strong! Is it? Yes.";
    expect(firstNSentences(text, 1)).toBe("The U.S. economy grew 3.5% in Q3.");
    expect(firstNSentences(text, 2)).toBe("The U.S. economy grew 3.5% in Q3. Dr. Smith said it is strong!");
  });

  it("returns full text when fewer sentences than requested", () => {
    expect(firstNSentences("Only one sentence.", 5)).toBe("Only one sentence.");
    expect(firstNSentences("", 3)).toBe("");
  });
});

describe("chunkText", () => {
  it("returns empty array for blank text", () => {
    expect(chunkText("   \n\t ")).toEqual([]);
  });

  it("splits long text with overlap and covers the end", () => {
    const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} has some words in it.`).join(" ");
    const chunks = chunkText(text, { maxChars: 200, overlapChars: 40 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(200);
      expect(text.slice(c.start, c.end)).toBe(c.text);
    }
    expect(chunks[chunks.length - 1].end).toBe(text.length);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].start).toBeLessThan(chunks[i - 1].end);
    }
  });
});

describe("reciprocalRankFusion", () => {
  it("ranks items appearing in both lists higher", () => {
    const fused = reciprocalRankFusion([
      [{ slug: "a" }, { slug: "b" }],
      [{ slug: "b" }, { slug: "c" }],
    ]);
    expect(fused.get("b")).toBeCloseTo(1 / 62 + 1 / 61);
    expect(fused.get("a")).toBeCloseTo(1 / 61);
    expect(fused.get("b")!).toBeGreaterThan(fused.get("a")!);
    expect(fused.get("a")!).toBeGreaterThan(fused.get("c")!);
  });

  it("respects weights", () => {
    const fused = reciprocalRankFusion([[{ slug: "a", weight: 2 }], [{ slug: "b", weight: 1 }]]);
    expect(fused.get("a")).toBeCloseTo(2 / 61);
    expect(fused.get("b")).toBeCloseTo(1 / 61);
  });
});

describe("withDeadline", () => {
  it("normalizes SDK abort errors into DeadlineError", async () => {
    const err = await withDeadline(5, () =>
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(Object.assign(new Error("Request was aborted."), { name: "APIUserAbortError" }));
        }, 20);
      }),
    ).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(DeadlineError);
  });

  it("passes non-deadline errors through unchanged", async () => {
    const original = new Error("boom");
    await expect(withDeadline(1000, () => Promise.reject(original))).rejects.toBe(original);
  });

  it("rejects even when the wrapped function ignores the abort signal", async () => {
    const started = Date.now();
    await expect(withDeadline(20, () => new Promise(() => {}))).rejects.toBeInstanceOf(DeadlineError);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe("buildCaption", () => {
  const channel = { id: "@acta_world_news", name: "World news" };
  const now = new Date("2026-01-01T12:00:00Z").getTime();

  beforeEach(() => {
    getChannelMock.mockReset();
  });

  it("escapes html and truncates before closing tags", () => {
    const caption = buildCaption("A & B <script>", "word ".repeat(500), channel);
    expect(caption.length).toBeLessThanOrEqual(1024);
    expect(caption).toContain("<b>A &amp; B &lt;script&gt;</b>");
    expect(caption).not.toContain("<script>");
    expect(caption.endsWith('</a>')).toBe(true);
    expect(caption).toContain('<a href="https://t.me/acta_world_news">World news</a>');
  });

  it("keeps short captions unchanged", () => {
    expect(buildCaption("Head", "Body", channel)).toBe(
      '<b>Head</b>\n\nBody\n\n<a href="https://t.me/acta_world_news">World news</a>',
    );
  });

  it("turns literal backslash-n into real newlines", () => {
    const caption = buildCaption("Head", "First paragraph.\\n\\nSecond paragraph.", channel);
    expect(caption).toBe(
      '<b>Head</b>\n\nFirst paragraph.\n\nSecond paragraph.\n\n<a href="https://t.me/acta_world_news">World news</a>',
    );
    expect(caption).not.toContain("\\n");
  });

  it("normalizes double-escaped and CRLF newline sequences", () => {
    const caption = buildCaption("Head\\nLine", "A\\\\n\\\\nB\\r\\nC", channel);
    expect(caption).toContain("<b>Head Line</b>");
    expect(caption).toContain("A\n\nB\nC");
    expect(caption).not.toContain("\\n");
  });

  it("decidePost uses 50 minute cooldown", () => {
    expect(POST_COOLDOWN_MS).toBe(50 * 60 * 1000);
  });
});

describe("decidePost", () => {
  const stateTable = "NewsbotState";
  const channelId = "@acta_world_news";
  const now = new Date("2026-01-01T12:00:00Z");

  it("allows posting when cooldown elapsed", async () => {
    getChannelMock.mockResolvedValue({ id: channelId, lastPostedAt: "2026-01-01T10:00:00Z" });
    const d = await decidePost(stateTable, channelId, 50, now);
    expect(d).toMatchObject({ skip: false, bypassed: false });
  });

  it("skips low score inside cooldown", async () => {
    getChannelMock.mockResolvedValue({ id: channelId, lastPostedAt: "2026-01-01T11:30:00Z" });
    const d = await decidePost(stateTable, channelId, 50, now);
    expect(d.skip).toBe(true);
    expect(d.bypassed).toBe(false);
  });

  it("allows high score bypass inside cooldown, once per hour", async () => {
    getChannelMock.mockResolvedValueOnce({ id: channelId, lastPostedAt: "2026-01-01T11:30:00Z" });
    const first = await decidePost(stateTable, channelId, 90, now);
    expect(first).toMatchObject({ skip: false, bypassed: true });

    getChannelMock.mockResolvedValueOnce({
      id: channelId,
      lastPostedAt: "2026-01-01T11:30:00Z",
      lastCooldownBypassAt: "2026-01-01T11:45:00Z",
    });
    const second = await decidePost(stateTable, channelId, 95, now);
    expect(second.skip).toBe(true);
    expect(second.reason).toContain("already used");
  });

  it("allows bypass again after an hour", async () => {
    getChannelMock.mockResolvedValue({
      id: channelId,
      lastPostedAt: "2026-01-01T11:30:00Z",
      lastCooldownBypassAt: "2026-01-01T10:30:00Z",
    });
    const d = await decidePost(stateTable, channelId, 90, now);
    expect(d).toMatchObject({ skip: false, bypassed: true });
  });
});

describe("html helpers", () => {
  it("escapes and truncates", () => {
    expect(escapeHtml("a & b < c > d")).toBe("a &amp; b &lt; c &gt; d");
    expect(truncatePlain("abcdef", 4)).toBe("abc…");
    expect(truncatePlain("abc", 10)).toBe("abc");
  });
});
