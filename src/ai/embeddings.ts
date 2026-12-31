import OpenAI from "openai";
import { getOpenAIKey } from "../secrets.js";

export const EMBEDDING_MODEL = "text-embedding-3-small";
export const EMBEDDING_DIMENSIONS = 1536;
const BATCH_SIZE = 100;
const EMBEDDING_TIMEOUT_MS = 20_000;

export async function createEmbeddingClient(): Promise<OpenAI> {
  const apiKey = await getOpenAIKey();
  return new OpenAI({ apiKey, maxRetries: 0, timeout: EMBEDDING_TIMEOUT_MS });
}

export async function embedTexts(
  client: OpenAI,
  texts: string[],
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<number[][]> {
  const vectors: number[][] = [];

  for (let start = 0; start < texts.length; start += BATCH_SIZE) {
    const batch = texts.slice(start, start + BATCH_SIZE);
    const requestOptions: { signal?: AbortSignal; timeout?: number } = {};
    if (options.signal) requestOptions.signal = options.signal;
    if (options.timeoutMs !== undefined) requestOptions.timeout = options.timeoutMs;
    const response = await client.embeddings.create(
      {
        model: EMBEDDING_MODEL,
        input: batch,
        dimensions: EMBEDDING_DIMENSIONS,
      },
      Object.keys(requestOptions).length > 0 ? requestOptions : undefined,
    );

    const ordered = [...response.data].sort((a, b) => a.index - b.index);
    vectors.push(...ordered.map((item) => item.embedding));
  }

  return vectors;
}

export function embeddingTextFor(article: { headline?: string | null; summary?: string | null }): string {
  return `${article.headline ?? ""} ${article.summary ?? ""}`.trim();
}
