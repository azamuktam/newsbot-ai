import { describe, it, expect } from "vitest";
import {
  budgetStopReason,
  RepeatGuard,
  totalTokens,
  MAX_COST_USD,
  MAX_TOTAL_TOKENS,
} from "../src/admin/limits.js";
import { EMPTY_USAGE, type Usage } from "../src/ai/cost.js";

const usage = (input: number, output: number, cache = 0): Usage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cache,
});

describe("agent stopping limits", () => {
  it("allows a normal run under budget", () => {
    expect(budgetStopReason("deepseek-flash", usage(2000, 500, 1000))).toBeNull();
  });

  it("stops when the token budget is reached", () => {
    const reason = budgetStopReason("deepseek-flash", usage(49_000, 1_000));
    expect(reason).toContain("token budget reached");
    expect(totalTokens(usage(49_000, 1_000))).toBe(MAX_TOTAL_TOKENS);
  });

  it("stops when the cost budget is reached", () => {
    // deepseek-flash output is $1.10 per 1M tokens; 20k output = $0.022 > $0.02
    const reason = budgetStopReason("deepseek-flash", usage(100, 20_000));
    expect(reason).toContain("cost budget reached");
    expect(MAX_COST_USD).toBe(0.02);
  });

  it("cost cap does not crash for an unpriced model (token cap still applies)", () => {
    expect(budgetStopReason("unknown-model", usage(100, 100))).toBeNull();
    expect(budgetStopReason("unknown-model", usage(60_000, 100))).toContain("token budget reached");
  });

  it("does not stop on empty usage", () => {
    expect(budgetStopReason("deepseek-flash", EMPTY_USAGE)).toBeNull();
  });

  it("RepeatGuard flags the same tool call twice in a row", () => {
    const guard = new RepeatGuard();
    expect(guard.isRepeat("semantic_search", { query: "ukraine" })).toBe(false);
    expect(guard.isRepeat("semantic_search", { query: "ukraine" })).toBe(true);
  });

  it("RepeatGuard allows different tools or arguments and resets on change", () => {
    const guard = new RepeatGuard();
    expect(guard.isRepeat("semantic_search", { query: "ukraine" })).toBe(false);
    expect(guard.isRepeat("semantic_search", { query: "ukraine", days: 7 })).toBe(false);
    expect(guard.isRepeat("get_channel_state", {})).toBe(false);
    expect(guard.isRepeat("get_channel_state", {})).toBe(true);
  });

  it("RepeatGuard treats argument key order as different signatures (simple JSON compare)", () => {
    const guard = new RepeatGuard();
    expect(guard.isRepeat("search", { a: 1, b: 2 })).toBe(false);
    expect(guard.isRepeat("search", { b: 2, a: 1 })).toBe(false);
  });
});
