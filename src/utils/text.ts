/**
 * Models following prompts that say "separate with \n\n" sometimes return
 * literal backslash-n sequences (even double-escaped) instead of real newlines.
 * Convert those to actual newlines before storing or posting.
 */
export function normalizeNewlines(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\\+r\\+n/g, "\n")
    .replace(/\\+n/g, "\n")
    .replace(/\\+r/g, "\n");
}

export function normalizeHeadline(text: string): string {
  return normalizeNewlines(text).replace(/\s*\n+\s*/g, " ").trim();
}
