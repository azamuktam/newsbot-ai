export interface TelegramChat {
  id: number;
  type: string;
}

export interface TelegramFrom {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
}

export interface TelegramMessage {
  message_id: number;
  chat: TelegramChat;
  from?: TelegramFrom;
  date: number;
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from?: TelegramFrom;
  data?: string;
  message?: TelegramMessage;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

import { stripHtml } from "../utils/html.js";

const TELEGRAM_API = "https://api.telegram.org";
const MAX_MESSAGE_LENGTH = 4096;
const TELEGRAM_TIMEOUT_MS = 10_000;

export async function sendMessage(
  token: string,
  chatId: number,
  text: string,
  timeoutMs: number = TELEGRAM_TIMEOUT_MS,
): Promise<void> {
  const payload = JSON.stringify({
    chat_id: chatId,
    text,
    parse_mode: "HTML",
  });
  const timeout = Math.max(1000, Math.min(timeoutMs, TELEGRAM_TIMEOUT_MS));

  const res = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: payload,
    signal: AbortSignal.timeout(timeout),
  });

  if (!res.ok) {
    const detail = await res.text();
    if (res.status === 400) {
      console.warn(`Telegram sendMessage HTML failed (400); retrying as plain text`);
      const plain = await fetch(`${TELEGRAM_API}/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text: stripHtml(text).slice(0, MAX_MESSAGE_LENGTH) }),
        signal: AbortSignal.timeout(timeout),
      });
      if (plain.ok) return;
      throw new Error(`Telegram sendMessage failed (${plain.status}): ${await plain.text()}`);
    }
    throw new Error(`Telegram sendMessage failed (${res.status}): ${detail}`);
  }
}
