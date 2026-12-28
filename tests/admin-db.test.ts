import { describe, it, expect, vi, beforeEach } from "vitest";
const sendMock = vi.fn();
vi.mock("../src/db/client.js", () => ({ ddb: { send: (...args: unknown[]) => sendMock(...args) } }));
import { listArticles } from "../src/admin/db.js";

function makeItem(slug: string, posted: string, publishedAt: string) {
  return { slug, posted, publishedAt, status: "confirmed" };
}

describe("listArticles posted partition filter", () => {
  beforeEach(() => {
    sendMock.mockReset();
  });

  it("defaults to the draft partition", async () => {
    sendMock.mockResolvedValue({ Items: [makeItem("a", "draft", "2026-01-01T00:00:00Z")] });
    const rows = await listArticles("NewsbotData", { limit: 5 });
    expect(rows.map((r) => r.slug)).toEqual(["a"]);
    expect(sendMock).toHaveBeenCalledOnce();
    expect(sendMock.mock.calls[0][0].input.ExpressionAttributeValues[":p"]).toBe("draft");
  });

  it("queries the posted partition when asked", async () => {
    sendMock.mockResolvedValue({ Items: [makeItem("b", "posted", "2026-01-02T00:00:00Z")] });
    const rows = await listArticles("NewsbotData", { posted: "posted", limit: 5 });
    expect(rows.map((r) => r.slug)).toEqual(["b"]);
    expect(sendMock.mock.calls[0][0].input.ExpressionAttributeValues[":p"]).toBe("posted");
  });

  it("applies status filter with posted partition", async () => {
    sendMock.mockResolvedValue({ Items: [] });
    await listArticles("NewsbotData", { posted: "failed", status: "confirmed", limit: 5 });
    const input = sendMock.mock.calls[0][0].input;
    expect(input.FilterExpression).toBe("#status = :status");
    expect(input.ExpressionAttributeValues[":status"]).toBe("confirmed");
    expect(input.ExpressionAttributeValues[":p"]).toBe("failed");
  });

  it("merges draft, posted and failed for posted=all sorted by publishedAt desc", async () => {
    sendMock
      .mockResolvedValueOnce({ Items: [makeItem("d1", "draft", "2026-01-03T00:00:00Z")] })
      .mockResolvedValueOnce({ Items: [makeItem("p1", "posted", "2026-01-05T00:00:00Z")] })
      .mockResolvedValueOnce({ Items: [makeItem("f1", "failed", "2026-01-04T00:00:00Z")] });
    const rows = await listArticles("NewsbotData", { posted: "all", limit: 5 });
    expect(sendMock).toHaveBeenCalledTimes(3);
    const parts = sendMock.mock.calls.map((c) => c[0].input.ExpressionAttributeValues[":p"]).sort();
    expect(parts).toEqual(["draft", "failed", "posted"]);
    expect(rows.map((r) => r.slug)).toEqual(["p1", "f1", "d1"]);
  });

  it("limits merged results", async () => {
    sendMock
      .mockResolvedValueOnce({ Items: [makeItem("d1", "draft", "2026-01-01T00:00:00Z"), makeItem("d2", "draft", "2026-01-03T00:00:00Z")] })
      .mockResolvedValueOnce({ Items: [makeItem("p1", "posted", "2026-01-02T00:00:00Z")] })
      .mockResolvedValueOnce({ Items: [] });
    const rows = await listArticles("NewsbotData", { posted: "all", limit: 2 });
    expect(rows.map((r) => r.slug)).toEqual(["d2", "p1"]);
  });
});
