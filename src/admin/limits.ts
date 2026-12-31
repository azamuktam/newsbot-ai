import { estimateCost, type Usage } from "../ai/cost.js";

export const MAX_STEPS = 8;
export const TOTAL_BUDGET_MS = 26_000;
export const REPLY_RESERVE_MS = 4_000;
export const MAX_COST_USD = 0.02;
export const MAX_TOTAL_TOKENS = 50_000;

export function totalTokens(usage: Usage): number {
  return usage.input_tokens + usage.output_tokens;
}

export function budgetStopReason(model: string, usage: Usage): string | null {
  if (totalTokens(usage) >= MAX_TOTAL_TOKENS) {
    return `token budget reached (${totalTokens(usage)} tokens)`;
  }
  const cost = estimateCost(model, usage);
  if (cost !== null && cost >= MAX_COST_USD) {
    return `cost budget reached ($${cost.toFixed(4)})`;
  }
  return null;
}

export class RepeatGuard {
  private lastSignature: string | null = null;

  isRepeat(toolName: string, input: unknown): boolean {
    const signature = `${toolName}:${JSON.stringify(input ?? {})}`;
    if (signature === this.lastSignature) return true;
    this.lastSignature = signature;
    return false;
  }
}
