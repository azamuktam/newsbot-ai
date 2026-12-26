import { createHash } from "node:crypto";

export const SCHEMA_VERSION = "1";

export function shortHash(text: string, length = 8): string {
  return createHash("sha256").update(text).digest("hex").slice(0, length);
}

export function promptHash(prompt: string): string {
  return shortHash(prompt.trim());
}

export function toolsHash(tools: unknown): string {
  return shortHash(JSON.stringify(tools));
}
