import { describe, it, expect, vi, beforeEach } from "vitest";

const sendMock = vi.fn();
vi.mock("../src/db/client.js", () => ({
  ddb: { send: (...args: unknown[]) => sendMock(...args) },
}));
const getChannelMock = vi.fn();
vi.mock("../src/db/state.js", () => ({
  getChannel: (...args: unknown[]) => getChannelMock(...args),
}));

import {
  reservePostingSlot,
  completePostingSlot,
  releasePostingSlot,
  POST_COOLDOWN_MS,
} from "../src/poster/cooldown.js";

const now = new Date("2026-06-01T12:00:00Z");
const recent = new Date(now.getTime() - 10 * 60 * 1000).toISOString().slice(0, 19) + "Z";
const old = new Date(now.getTime() - POST_COOLDOWN_MS - 60_000).toISOString().slice(0, 19) + "Z";

function expectExpressionPlaceholdersDefined(input: {
  UpdateExpression?: string;
  ConditionExpression?: string;
  ExpressionAttributeValues?: Record<string, unknown>;
}) {
  const expressions = `${input.UpdateExpression ?? ""} ${input.ConditionExpression ?? ""}`;
  const placeholders = new Set([...expressions.matchAll(/:[A-Za-z0-9_]+/g)].map((match) => match[0]));
  for (const placeholder of placeholders) {
    expect(input.ExpressionAttributeValues, `missing value for ${placeholder}`).toHaveProperty(placeholder);
  }
}

describe("atomic posting slot reservation", () => {
  beforeEach(() => {
    sendMock.mockReset();
    sendMock.mockResolvedValue({});
    getChannelMock.mockReset();
  });

  it("re-checks cooldown/bypass in the UpdateItem condition and consumes bypass atomically", async () => {
    getChannelMock.mockResolvedValue({ id: "@c", lastPostedAt: recent });
    const res = await reservePostingSlot("NewsbotState", "@c", {
      score: 90,
      now,
      owner: "owner-1",
    });
    expect(res).toMatchObject({ acquired: true, bypassed: true, owner: "owner-1" });
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toContain("slotUntil");
    expect(input.ConditionExpression).toContain("lastPostedAt > :cooldownCutoff");
    expect(input.ConditionExpression).toContain("lastCooldownBypassAt");
    expect(input.UpdateExpression).toContain("lastCooldownBypassAt = :now");
    expect(input.ExpressionAttributeValues[":owner"]).toBe("owner-1");
    expect(input.ExpressionAttributeValues[":slotBypassed"]).toBe(true);
    expectExpressionPlaceholdersDefined(input);
  });

  it("second concurrent invocation loses the conditional write", async () => {
    getChannelMock.mockResolvedValue({ id: "@c", lastPostedAt: recent });
    sendMock.mockRejectedValueOnce(Object.assign(new Error("exists"), { name: "ConditionalCheckFailedException" }));
    const res = await reservePostingSlot("NewsbotState", "@c", { score: 90, now });
    expect(res.acquired).toBe(false);
  });

  it("manual approval ignores cooldown but still takes the slot and does not consume bypass", async () => {
    getChannelMock.mockResolvedValue({ id: "@c", lastPostedAt: recent });
    const res = await reservePostingSlot("NewsbotState", "@c", {
      score: 10,
      now,
      manual: true,
      owner: "manual-1",
    });
    expect(res).toMatchObject({ acquired: true, bypassed: false });
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).not.toContain("cooldownCutoff");
    expect(input.UpdateExpression).not.toContain("lastCooldownBypassAt");
    expect(input.ExpressionAttributeValues[":slotBypassed"]).toBe(false);
    expectExpressionPlaceholdersDefined(input);
  });

  it("normal reservation succeeds only when cooldown elapsed and slot is free", async () => {
    getChannelMock.mockResolvedValue({ id: "@c", lastPostedAt: old });
    const res = await reservePostingSlot("NewsbotState", "@c", { score: 10, now, owner: "o" });
    expect(res.acquired).toBe(true);
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toContain("attribute_not_exists(lastPostedAt) OR lastPostedAt <= :cooldownCutoff");
    expect(input.ExpressionAttributeValues[":slotBypassed"]).toBe(false);
    expectExpressionPlaceholdersDefined(input);
  });

  it("completePostingSlot sets lastPostedAt and clears the slot only for the owner", async () => {
    expect(await completePostingSlot("NewsbotState", "@c", "owner-1", now)).toBe(true);
    const input = sendMock.mock.calls[0][0].input;
    expect(input.ConditionExpression).toBe("slotOwner = :owner");
    expect(input.UpdateExpression).toContain("lastPostedAt = :t");
    expect(input.UpdateExpression).toContain("REMOVE slotOwner, slotUntil, slotBypassed");
  });

  it("releasePostingSlot clears the slot only for the owner", async () => {
    expect(await releasePostingSlot("NewsbotState", "@c", "owner-1")).toBe(true);
    const input = sendMock.mock.calls[0][0].input;
    expect(input.UpdateExpression).toBe("REMOVE slotOwner, slotUntil, slotBypassed");
    expect(input.ConditionExpression).toBe("slotOwner = :owner");
  });
});
