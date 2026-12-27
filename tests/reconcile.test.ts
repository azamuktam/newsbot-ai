import { describe, it, expect, vi, beforeEach } from "vitest";

const sendMock = vi.fn();
vi.mock("../src/db/client.js", () => ({
  ddb: { send: (...args: unknown[]) => sendMock(...args) },
}));
import { reconcileStaleClaims } from "../src/reconcile.js";
import { isStaleClaim } from "../src/admin/webhook.js";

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

  it("resets stale posting claims to failed and stale scoring to draft", async () => {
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
    expect(postingUpdate.UpdateExpression).toContain("posted = :failed");
    expect(postingUpdate.ConditionExpression).toContain("posted = :posting");
    const scoringUpdate = sendMock.mock.calls[3][0].input;
    expect(scoringUpdate.ExpressionAttributeValues[":draft"]).toBe("draft");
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
