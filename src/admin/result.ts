export const MAX_TOOL_RESULT_CHARS = 4000;

function trimValue(value: unknown, budget: number): unknown {
  if (typeof value === "string") {
    const max = Math.max(40, budget);
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    let remaining = budget;
    for (const item of value) {
      const size = (JSON.stringify(item) ?? "").length;
      if (out.length > 0 && size > remaining) break;
      const trimmed = trimValue(item, Math.max(60, remaining));
      out.push(trimmed);
      remaining -= size;
      if (remaining <= 0) break;
    }
    return out;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = trimValue(entry, Math.max(60, budget));
    }
    return out;
  }
  return value;
}

/**
 * Serialize a tool result as valid JSON within maxChars. Trims strings and
 * array elements before serialization instead of slicing mid-document.
 */
export function serializeToolResult(result: unknown, maxChars = MAX_TOOL_RESULT_CHARS): string {
  const json = JSON.stringify(result);
  if (json.length <= maxChars) return json;
  if (result && typeof result === "object") {
    const trimmed = trimValue(result, maxChars);
    const trimmedJson = JSON.stringify(trimmed);
    if (trimmedJson.length <= maxChars) return trimmedJson;
    // Still too large: keep only structural metadata plus a bounded preview.
    return JSON.stringify({
      truncated: true,
      originalChars: json.length,
      preview: json.slice(0, Math.max(0, maxChars - 100)),
    });
  }
  return JSON.stringify({ truncated: true, originalChars: json.length, value: json.slice(0, maxChars - 100) });
}
