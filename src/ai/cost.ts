export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
}

interface ModelPricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok: number;
}

// USD per 1M tokens. Prices change; re-check platform.deepseek.com before quoting a number.
// cache_read_input_tokens is billed separately and is assumed NOT to be part of input_tokens.
const PRICING: Record<string, ModelPricing> = {
  "deepseek-flash": { inputPerMTok: 0.27, outputPerMTok: 1.1, cacheReadPerMTok: 0.07 },
  "deepseek-v4-flash": { inputPerMTok: 0.27, outputPerMTok: 1.1, cacheReadPerMTok: 0.07 },
  "deepseek-pro": { inputPerMTok: 0.55, outputPerMTok: 2.19, cacheReadPerMTok: 0.14 },
};

export const EMPTY_USAGE: Usage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
};

export type UsageLike = { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null };

export function addUsage(total: Usage, usage: UsageLike): Usage {
  return {
    input_tokens: total.input_tokens + usage.input_tokens,
    output_tokens: total.output_tokens + usage.output_tokens,
    cache_read_input_tokens: total.cache_read_input_tokens + (usage.cache_read_input_tokens ?? 0),
  };
}

export function estimateCost(model: string, usage: Usage): number | null {
  const price = PRICING[model];
  if (!price) return null;

  return (
    (usage.input_tokens * price.inputPerMTok +
      usage.cache_read_input_tokens * price.cacheReadPerMTok +
      usage.output_tokens * price.outputPerMTok) /
    1_000_000
  );
}

export function formatCost(usd: number | null): string {
  return usd === null ? "unpriced" : `$${usd.toFixed(6)}`;
}

export function formatUsage(usage: Usage): string {
  const cached = usage.cache_read_input_tokens > 0 ? ` cached=${usage.cache_read_input_tokens}` : "";
  return `in=${usage.input_tokens} out=${usage.output_tokens}${cached}`;
}
