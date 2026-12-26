export interface Config {
  newsTable: string;
  stateTable: string;
  indexName: string;
  category: string;
  channelId: string;
  deepseekApiUrl: string;
  model: string;
}

export function loadConfig(): Config {
  return {
    newsTable: requireEnv("NEWS_TABLE"),
    stateTable: requireEnv("STATE_TABLE"),
    indexName: process.env.POSTED_PUBLISHED_AT_INDEX ?? "PostedPublishedAtIndex",
    category: process.env.POSTER_CATEGORY ?? "world",
    channelId: requireEnv("TELEGRAM_CHANNEL_ID"),
    deepseekApiUrl: process.env.DEEPSEEK_API_URL ?? "https://api.deepseek.com/anthropic",
    model: process.env.DEEPSEEK_MODEL ?? "deepseek-flash",
  };
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}
