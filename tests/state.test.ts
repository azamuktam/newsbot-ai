import { describe, it, expect, vi, beforeEach } from "vitest";

const sendMock = vi.fn();
vi.mock("../src/db/client.js", () => ({
  ddb: { send: (...args: unknown[]) => sendMock(...args) },
}));

import {
  claimConfirmedPosting,
  claimForPosting,
  markArticlePosted,
  markArticlePostingFailed,
  markPendingReview,
  releasePostingClaim,
  setArticleApproval,
} from "../src/poster/db.js";

const conditionalFailure = () => Object.assign(new Error("failed"), { name: "ConditionalCheckFailedException" });

describe("explicit state transitions", () => {
  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({});
  });

  it("claimForPosting only claims scored drafts with no approval and moves posted -> posting", async () => {
    expect(await claimForPosting("NewsbotData", "aaaaaaaaaaaa")).toBe(true);
    const input = sendMock.mock.calls[0][0].input;
    expect(input.UpdateExpression).toContain("posted = :posting");
    expect(input.ConditionExpression).toContain("#st = :scored");
    expect(input.ConditionExpression).toContain("posted = :draft");
    expect(input.ConditionExpression).toContain("approval");
  });

  it("claimForPosting returns false when another worker already claimed", async () => {
    sendMock.mockRejectedValue(conditionalFailure());
    expect(await claimForPosting("NewsbotData", "aaaaaaaaaaaa")).toBe(false);
  });

  it("claimConfirmedPosting requires approval = approved and posted = draft", async () => {
    expect(await claimConfirmedPosting("NewsbotData", "aaaaaaaaaaaa")).toBe(true);
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toContain("approval = :approved");
    expect(input.ConditionExpression).toContain("posted = :draft");
    expect(input.UpdateExpression).toContain("posted = :posting");
  });

  it("markArticlePosted requires posted = posting and sets posted/approval/enriched", async () => {
    await markArticlePosted("NewsbotData", "aaaaaaaaaaaa", 42);
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toBe("posted = :posting");
    expect(input.UpdateExpression).toContain("posted = :p");
    expect(input.UpdateExpression).toContain("approval = :approved");
    expect(input.UpdateExpression).toContain("enriched = :true");
    expect(input.ExpressionAttributeValues[":m"]).toBe(42);
    expect(input.ExpressionAttributeValues[":p"]).toBe("posted");
  });

  it("markArticlePostingFailed only fails a claimed (posting) article", async () => {
    await markArticlePostingFailed("NewsbotData", "aaaaaaaaaaaa");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toBe("posted = :posting");
    expect(input.ExpressionAttributeValues[":p"]).toBe("failed");
  });

  it("markPendingReview releases posting -> draft and sets pending approval", async () => {
    await markPendingReview("NewsbotData", "aaaaaaaaaaaa");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toBe("posted = :posting");
    expect(input.UpdateExpression).toContain("posted = :draft");
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":pending": "pending",
      ":sent": "sent_for_confirmation",
    });
  });

  it("releasePostingClaim resets posting to draft with approval/status", async () => {
    await releasePostingClaim("NewsbotData", "aaaaaaaaaaaa", "none", "scored");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toBe("posted = :posting");
    expect(input.ExpressionAttributeValues).toMatchObject({
      ":draft": "draft",
      ":a": "none",
      ":s": "scored",
    });
  });

  it("setArticleApproval writes approval and optional status", async () => {
    await setArticleApproval("NewsbotData", "aaaaaaaaaaaa", "pending", "sent_for_confirmation");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.UpdateExpression).toContain("approval = :a");
    expect(input.UpdateExpression).toContain("#st = :s");
    expect(input.ExpressionAttributeValues).toMatchObject({ ":a": "pending", ":s": "sent_for_confirmation" });
  });

  it("markArticlePosted records postedAt and clears publishQueuedAt", async () => {
    await markArticlePosted("NewsbotData", "aaaaaaaaaaaa", 42);
    const input = sendMock.mock.calls[0][0].input;
    expect(input.UpdateExpression).toContain("postedAt = :u");
    expect(input.UpdateExpression).toContain("REMOVE publishQueuedAt");
  });

  it("setArticleDecision only transitions from pending review and persists publishQueuedAt on approve", async () => {
    const { setArticleDecision } = await import("../src/db/workflow.js");
    await setArticleDecision("NewsbotData", "aaaaaaaaaaaa", "approved");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toContain("#st = :sent");
    expect(input.ConditionExpression).toContain("posted = :draft");
    expect(input.ConditionExpression).toContain("approval = :pending");
    expect(input.UpdateExpression).toContain("publishQueuedAt = :u");
    expect(input.ExpressionAttributeValues[":s"]).toBe("confirmed");
    expect(input.ExpressionAttributeValues[":a"]).toBe("approved");
  });

  it("reject decision records rejected without queueing publish", async () => {
    const { setArticleDecision } = await import("../src/db/workflow.js");
    await setArticleDecision("NewsbotData", "aaaaaaaaaaaa", "rejected");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.UpdateExpression).not.toContain("publishQueuedAt");
    expect(input.ExpressionAttributeValues[":s"]).toBe("rejected");
  });

  it("requeueUncertainArticle refuses when a messageId is recorded", async () => {
    const { requeueUncertainArticle } = await import("../src/db/workflow.js");
    await requeueUncertainArticle("NewsbotData", "aaaaaaaaaaaa");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toContain("posted = :uncertain");
    expect(input.ConditionExpression).toContain("attribute_not_exists(messageId) OR messageId = :zero");
  });

  it("setArticleApproval without status keeps status unchanged", async () => {
    await setArticleApproval("NewsbotData", "aaaaaaaaaaaa", "rejected");
    const input = sendMock.mock.calls[0][0].input;
    expect(input.UpdateExpression).toBe("SET approval = :a, updatedAt = :u");
    expect(input.ExpressionAttributeNames).toBeUndefined();
  });
});
