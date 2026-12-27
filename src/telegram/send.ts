import { stripHtml } from "../utils/html.js";

export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface TelegramSendResult {
  message_id: number;
}

const TELEGRAM_API = "https://api.telegram.org";
const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const TELEGRAM_TIMEOUT_MS = 10_000;

export function inlineKeyboard(rows: InlineButton[][]): { inline_keyboard: InlineButton[][] } {
  return { inline_keyboard: rows };
}

async function call(
  token: string,
  method: string,
  payload: Record<string, unknown>,
  limits: { field: "text" | "caption"; max: number } | null = null,
): Promise<TelegramSendResult> {
  const res = await fetch(`${TELEGRAM_API}/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
  });
  const text = await res.text();

  if (!res.ok) {
    if (res.status === 400 && payload.parse_mode === "HTML" && limits) {
      const plainPayload: Record<string, unknown> = { ...payload };
      delete plainPayload.parse_mode;
      const rawValue = String(payload[limits.field] ?? "");
      plainPayload[limits.field] = stripHtml(rawValue).slice(0, limits.max);
      console.warn(`Telegram ${method} HTML failed (${res.status}); retrying as plain text`);
      return call(token, method, plainPayload, null);
    }
    throw new Error(`Telegram ${method} failed (${res.status}): ${text}`);
  }

  const parsed = JSON.parse(text) as { ok: boolean; result?: TelegramSendResult; description?: string };
  if (!parsed.ok || !parsed.result) throw new Error(`Telegram ${method} failed: ${parsed.description ?? text}`);
  return parsed.result;
}

export async function sendTelegramMessage(
  token: string,
  chatId: string | number,
  text: string,
  options: { keyboard?: InlineButton[][]; parseMode?: string } = {},
): Promise<TelegramSendResult> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text,
    parse_mode: options.parseMode ?? "HTML",
  };
  if (options.keyboard) payload.reply_markup = inlineKeyboard(options.keyboard);
  return call(token, "sendMessage", payload, { field: "text", max: MAX_TEXT });
}

export async function sendTelegramPhoto(
  token: string,
  chatId: string | number,
  photoUrl: string,
  caption: string,
  options: { keyboard?: InlineButton[][]; parseMode?: string } = {},
): Promise<TelegramSendResult> {
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    photo: photoUrl,
    caption,
    parse_mode: options.parseMode ?? "HTML",
  };
  if (options.keyboard) payload.reply_markup = inlineKeyboard(options.keyboard);
  return call(token, "sendPhoto", payload, { field: "caption", max: MAX_CAPTION });
}

export async function answerCallbackQuery(token: string, callbackQueryId: string, text: string): Promise<void> {
  const res = await fetch(`${TELEGRAM_API}/bot${token}/answerCallbackQuery`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text, show_alert: false }),
  });
  if (!res.ok) console.warn(`Telegram answerCallbackQuery failed (${res.status}): ${await res.text()}`);
}

export async function removeKeyboard(
  token: string,
  chatId: number,
  messageId: number,
): Promise<void> {
  const res = await fetch(`${TELEGRAM_API}/bot${token}/editMessageReplyMarkup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }),
  });
  if (!res.ok) console.warn(`Telegram editMessageReplyMarkup failed (${res.status}): ${await res.text()}`);
}
