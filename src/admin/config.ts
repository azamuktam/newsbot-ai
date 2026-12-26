import { getSecret } from "../secrets.js";

export interface AdminConfig {
  newsTable: string;
  stateTable: string;
  channelId: string;
  webhookSecret: string;
  adminChatIds: number[];
  deepseekApiUrl: string;
  model: string;
}

export function loadAdminConfig(): AdminConfig {
  return {
    newsTable: process.env.NEWS_TABLE ?? "NewsbotData",
    stateTable: process.env.STATE_TABLE ?? "NewsbotState",
    channelId: requireEnv("TELEGRAM_CHANNEL_ID"),
    webhookSecret: requireEnv("ADMIN_WEBHOOK_SECRET"),
    adminChatIds: requireEnv("ADMIN_CHAT_IDS")
      .split(",")
      .map((id) => Number(id.trim()))
      .filter((id) => Number.isFinite(id)),
    deepseekApiUrl: process.env.DEEPSEEK_API_URL ?? "https://api.deepseek.com/anthropic",
    model: process.env.DEEPSEEK_MODEL ?? "deepseek-flash",
  };
}

export function getAdminBotToken(): Promise<string> {
  return getSecret("/newsbot/admin-bot-token", "ADMIN_BOT_TOKEN");
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}
