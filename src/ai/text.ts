import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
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

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === "::" || lower === "::1") return true;
  if (lower.startsWith("::ffff:")) return isPrivateIpv4(lower.slice(7));
  if (lower.startsWith("::")) {
    // IPv4-compatible forms like ::127.0.0.1 or ::7f00:1
    const rest = lower.slice(2);
    if (rest.includes(".")) return isPrivateIpv4(rest);
    const parts = rest.split(":");
    const hi = Number.parseInt(parts[0] || "0", 16);
    const lo = Number.parseInt(parts[1] || "0", 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      const v4 = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
      return isPrivateIpv4(v4);
    }
    return true;
  }
  const first = Number.parseInt(lower.split(":")[0] || "0", 16);
  if (!Number.isFinite(first)) return true;
  // fc00::/7 unique local
  if ((first & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local (fe80-febf), fec0::/10 site-local
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xffc0) === 0xfec0) return true;
  // ff00::/8 multicast
  if ((first & 0xff00) === 0xff00) return true;
  return false;
}

export function isPrivateIp(ip: string): boolean {
  const bare = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const family = isIP(bare);
  if (family === 4) return isPrivateIpv4(bare);
  if (family === 6) return isPrivateIpv6(bare);
  return true;
}

export interface ValidatedUrl {
  url: URL;
  addresses: { address: string; family: number }[];
}

async function assertPublicUrl(raw: string): Promise<ValidatedUrl> {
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
  const bareHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(bareHost)) {
    if (isPrivateIp(bareHost)) throw new Error(`blocked address: ${host}`);
    return { url, addresses: [{ address: bareHost, family: isIP(bareHost) }] };
  }
  let addrs: { address: string; family: number }[];
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    throw new Error(`dns lookup failed: ${host}`);
  }
  if (addrs.length === 0 || addrs.some((a) => isPrivateIp(a.address))) {
    throw new Error(`host resolves to a blocked address: ${host}`);
  }
  return { url, addresses: addrs };
}

function pinnedDispatcher(addresses: { address: string; family: number }[]): Agent {
  return new Agent({
    connect: {
      lookup: (_hostname, options, callback) => {
        if (typeof options === "object" && options?.all) {
          callback(null, addresses.map((a) => ({ address: a.address, family: a.family })));
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      },
    },
  });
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
  let validated = await assertPublicUrl(url);
  let current = validated.url;
  let res: Awaited<ReturnType<typeof undiciFetch>> | null = null;
  let activeDispatcher: Agent | null = null;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const dispatcher = pinnedDispatcher(validated.addresses);
      activeDispatcher = dispatcher;
      // Use undici's own fetch: the global fetch is backed by Node's bundled
      // undici, which is a different major version from the npm Agent above.
      res = await undiciFetch(current, {
        signal,
        redirect: "manual",
        dispatcher,
        headers: { "user-agent": "Mozilla/5.0 (compatible; newsbot/1.0)" },
      });
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        await dispatcher.close().catch(() => {});
        activeDispatcher = null;
        res = null;
        if (!location) break;
        if (hop === MAX_REDIRECTS) throw new Error(`too many redirects for ${url}`);
        validated = await assertPublicUrl(new URL(location, current).toString());
        current = validated.url;
        continue;
      }
      break;
    }

    if (!res) throw new Error(`no response for ${url}`);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`http status ${res.status} for ${url}`);
    }

    // Keep the dispatcher alive until the body has been fully read or
    // cancelled; closing it before reading can stall streaming responses.
    const html = await readCapped(res, MAX_HTML_BYTES);
    await activeDispatcher?.close().catch(() => {});
    activeDispatcher = null;
    const { document } = parseHTML(html);
    const article = new Readability(document as never).parse();
    const text = article?.textContent?.trim() ?? "";
    if (!text) throw new Error(`no readable text at ${url}`);
    return text;
  } finally {
    await activeDispatcher?.close().catch(() => {});
  }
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
