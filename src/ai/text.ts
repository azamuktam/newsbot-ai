import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return true;
  const [a, b] = parts;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127) ||
    a >= 224
  );
}

function isPrivateIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (lower.startsWith("::ffff:")) return isPrivateIpv4(lower.slice(7));
    return lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80");
  }
  return true;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`invalid article url: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`unsupported protocol: ${url.protocol}`);
  if (url.username || url.password) throw new Error("credentials in url are not allowed");
  if (url.port && url.port !== "80" && url.port !== "443") throw new Error(`unsupported port: ${url.port}`);

  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
    throw new Error(`blocked host: ${host}`);
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`blocked address: ${host}`);
    return url;
  }
  let addrs: { address: string }[];
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    throw new Error(`dns lookup failed: ${host}`);
  }
  if (addrs.length === 0 || addrs.some((a) => isPrivateIp(a.address))) {
    throw new Error(`host resolves to a blocked address: ${host}`);
  }
  return url;
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error(`response too large (>${maxBytes} bytes)`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function fetchArticleText(url: string): Promise<string> {
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let current = await assertPublicUrl(url);
  let res: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    res = await fetch(current, {
      signal,
      redirect: "manual",
      headers: { "user-agent": "Mozilla/5.0 (compatible; newsbot/1.0)" },
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) break;
      if (hop === MAX_REDIRECTS) throw new Error(`too many redirects for ${url}`);
      current = await assertPublicUrl(new URL(location, current).toString());
      continue;
    }
    break;
  }

  if (!res) throw new Error(`no response for ${url}`);
  if (!res.ok) throw new Error(`http status ${res.status} for ${url}`);

  const html = await readCapped(res, MAX_HTML_BYTES);
  const { document } = parseHTML(html);
  const article = new Readability(document as never).parse();
  const text = article?.textContent?.trim() ?? "";
  if (!text) throw new Error(`no readable text at ${url}`);
  return text;
}

const ABBREVIATIONS = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "inc", "ltd", "co",
  "no", "fig", "gen", "gov", "sen", "rep", "col", "lt", "sgt", "capt", "mt", "ft",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
]);

export function firstNSentences(text: string, n: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (n <= 0 || !clean) return "";
  const sentences: string[] = [];
  let start = 0;

  for (let i = 0; i < clean.length && sentences.length < n; i++) {
    const ch = clean[i];
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    // skip decimals and ellipses
    if (ch === "." && /\d/.test(clean[i - 1] ?? "") && /\d/.test(clean[i + 1] ?? "")) continue;
    if (ch === "." && clean[i + 1] === ".") continue;

    const next = clean[i + 1];
    const nextNext = clean[i + 2];
    if (next !== undefined && next !== " " && next !== '"' && next !== "'" && next !== "”" && next !== ")") continue;
    if (next === " " && nextNext && /[a-z]/.test(nextNext)) continue;

    if (ch === ".") {
      const before = clean.slice(start, i);
      const wordMatch = before.match(/([A-Za-z]+)$/);
      const word = wordMatch?.[1] ?? "";
      if (word.length === 1 && /[A-Z]/.test(word)) {
        const prior = before.slice(0, before.length - 1).trimEnd();
        if (!prior || /[.!?]$/.test(prior) || prior.endsWith(".")) {
          // initial like "J. Smith" or end of "U.S."
        }
      }
      // abbreviations like Dr., etc. (but not at end after an initial like U.S.)
      const lower = word.toLowerCase();
      if (ABBREVIATIONS.has(lower)) continue;
      // dotted abbreviations: U.S., U.K., e.g., i.e., a.m., p.m.
      const dotted = before.match(/(?:^|[\s(])((?:[A-Za-z]\.)+)$/);
      if (dotted) {
        const seg = dotted[1];
        const letters = seg.replace(/\./g, "").toLowerCase();
        if (letters.length <= 4 && (letters === "eg" || letters === "ie" || /^[a-z]{1,4}$/.test(letters))) {
          // if followed by lowercase we already skipped; treat dotted abbrev as not sentence end unless uppercase next
          if (nextNext && /[a-z]/.test(nextNext)) continue;
          if (letters.length >= 1 && letters.length <= 4 && nextNext && /[A-Z]/.test(nextNext) && seg.length <= 4) {
            // "in the U.S. Next" -> sentence end allowed; but "U.S. officials" skipped above
          }
        }
      }
      // single-letter initials: "John F. Kennedy"
      if (word.length === 1 && /[A-Za-z]/.test(word)) continue;
      // decimal/version etc. handled above
    }

    const end = i + 1;
    const sentence = clean.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = i + 1;
    while (start < clean.length && /\s/.test(clean[start])) start++;
    i = start - 1;
  }

  if (sentences.length < n && start < clean.length) {
    const rest = clean.slice(start).trim();
    if (rest) sentences.push(rest);
  }
  return sentences.join(" ");
}
