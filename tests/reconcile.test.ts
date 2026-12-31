import { describe, it, expect, vi, beforeEach } from "vitest";

const sendMock = vi.fn();
vi.mock("../src/db/client.js", () => ({
  ddb: { send: (...args: unknown[]) => sendMock(...args) },
}));
import { reconcileStaleClaims } from "../src/reconcile.js";
import { isAuthorizedActor, isStaleClaim } from "../src/admin/webhook.js";
import { serializeToolResult } from "../src/admin/result.js";

describe("4.4 failure recovery helpers", () => {
  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({});
  });

  it("staleness check uses claimedAt with a 2 minute window", () => {
    const now = Date.parse("2026-01-01T12:10:00Z");
    expect(isStaleClaim("2026-01-01T12:09:00Z", now)).toBe(false);
    expect(isStaleClaim("2026-01-01T12:07:30Z", now)).toBe(true);
    expect(isStaleClaim(undefined, now)).toBe(false);
  });

  it("marks stale posting claims uncertain and stale scoring to draft", async () => {
    const now = new Date("2026-01-01T12:00:00Z");
    sendMock
      // posting query: one stale, one fresh
      .mockResolvedValueOnce({
        Items: [
          { slug: "stale1", updatedAt: "2026-01-01T11:40:00Z" },
          { slug: "fresh1", updatedAt: "2026-01-01T11:58:00Z" },
        ],
      })
      // posting update succeeds
      .mockResolvedValueOnce({})
      // scoring query: one stale
      .mockResolvedValueOnce({ Items: [{ slug: "stale2", updatedAt: "2026-01-01T11:30:00Z" }] })
      // scoring update succeeds
      .mockResolvedValueOnce({});

    const result = await reconcileStaleClaims("NewsbotData", now);
    expect(result).toEqual({ stalePosting: ["stale1"], staleScoring: ["stale2"] });
    const postingUpdate = sendMock.mock.calls[1][0].input;
    expect(postingUpdate.UpdateExpression).toContain("posted = :uncertain");
    expect(postingUpdate.ExpressionAttributeValues[":uncertain"]).toBe("uncertain");
    expect(postingUpdate.ConditionExpression).toContain("posted = :posting");
    const scoringUpdate = sendMock.mock.calls[3][0].input;
    expect(scoringUpdate.ExpressionAttributeValues[":draft"]).toBe("draft");
  });

  it("authorizes private chats and requires sender authorization in group chats", () => {
    expect(isAuthorizedActor([100], 100, "private", 100)).toBe(true);
    expect(isAuthorizedActor([100], 100, "private", 999)).toBe(false);
    expect(isAuthorizedActor([-500, 100], -500, "supergroup", 100)).toBe(true);
    expect(isAuthorizedActor([-500, 100], -500, "supergroup", 999)).toBe(false);
    expect(isAuthorizedActor([-500], -500, "group", undefined)).toBe(false);
  });

  it("serializes oversized tool results as valid JSON with structured trimming", () => {
    const result = {
      count: 50,
      articles: Array.from({ length: 50 }, (_, i) => ({
        slug: `${String(i).padStart(12, "0")}`,
        title: "x".repeat(200),
      })),
    };
    const json = serializeToolResult(result, 1000);
    expect(json.length).toBeLessThanOrEqual(1000);
    const parsed = JSON.parse(json);
    expect(Array.isArray(parsed.articles) || parsed.truncated === true).toBe(true);
  });

  it("ignores conditional failures from concurrent workers", async () => {
    const now = new Date("2026-01-01T12:00:00Z");
    const condFail = Object.assign(new Error("changed"), { name: "ConditionalCheckFailedException" });
    sendMock
      .mockResolvedValueOnce({ Items: [{ slug: "stale1", updatedAt: "2026-01-01T11:40:00Z" }] })
      .mockRejectedValueOnce(condFail)
      .mockResolvedValueOnce({ Items: [] });
    const result = await reconcileStaleClaims("NewsbotData", now);
    expect(result.stalePosting).toEqual([]);
  });
});
