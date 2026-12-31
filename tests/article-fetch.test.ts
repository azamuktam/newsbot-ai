import { describe, it, expect, vi, beforeEach } from "vitest";

let closed = false;
vi.mock("node:dns/promises", () => ({
  lookup: vi.fn().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
}));
vi.mock("undici", () => ({
  Agent: class FakeAgent {
    async close() {
      closed = true;
    }
  },
  fetch: vi.fn(),
}));

import { Agent, fetch as undiciFetch } from "undici";
import { fetchArticleText } from "../src/ai/text.js";

describe("article extraction dispatcher lifetime", () => {
  beforeEach(() => {
    closed = false;
    vi.mocked(undiciFetch).mockReset();
  });

  it("reads a streaming 1 MiB response before closing the dispatcher", async () => {
    const paragraphs = `<p>${"word ".repeat(200_000)}</p>`;
    const html = `<!doctype html><html><head><title>Test</title></head><body><article><h1>Test article</h1>${paragraphs}</article></body></html>`;
    const bytes = new TextEncoder().encode(html);
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (closed) throw new Error("body read after dispatcher close");
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.slice(offset, offset + 64 * 1024));
        offset += 64 * 1024;
      },
    });
    vi.mocked(undiciFetch).mockResolvedValue(
      new Response(body, { status: 200, headers: { "content-type": "text/html" } }) as never,
    );

    const text = await fetchArticleText("https://example.com/story");
    expect(Agent).toBeTruthy();
    expect(closed).toBe(true);
    expect(text.length).toBeGreaterThan(1000);
  });
});
