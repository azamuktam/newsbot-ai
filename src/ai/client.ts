import Anthropic from "@anthropic-ai/sdk";
import { getDeepSeekKey } from "../secrets.js";

export const LLM_TIMEOUT_MS = 25_000;

export async function createDeepSeekClient(baseURL: string): Promise<Anthropic> {
  const apiKey = await getDeepSeekKey();
  return new Anthropic({ baseURL, apiKey, maxRetries: 0 });
}
