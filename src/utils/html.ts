export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function stripHtml(text: string): string {
  return text.replace(/<[^>]*>/g, "");
}

export function truncatePlain(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…".slice(0, maxChars);
  return text.slice(0, maxChars - 1).trimEnd() + "…";
}
