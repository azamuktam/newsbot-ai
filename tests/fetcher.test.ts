import { describe, it, expect, vi } from "vitest";

const sendMock = vi.fn();
vi.mock("../src/db/client.js", () => ({
  ddb: { send: (...args: unknown[]) => sendMock(...args) },
}));

import {
  canonicalSlugForLink,
  cleanDescription,
  decodeEntities,
  extractRawSlug,
  fetchFeed,
  FEEDS,
  legacySlugForLink,
  saveNewsItems,
  shortSlug,
  slugForLink,
  type NewsItem,
} from "../src/fetcher/fetcher.js";

const bbcFeed = FEEDS[0];
const guardianFeed = FEEDS[1];
const skyFeed = FEEDS[2];

function fakeFetch(xml: string): typeof fetch {
  return (async () => new Response(xml, { status: 200 })) as unknown as typeof fetch;
}

describe("fetcher slug helpers", () => {
  it("extracts raw slug from a link", () => {
    expect(extractRawSlug("https://www.bbc.co.uk/news/articles/abc123?at_medium=RSS")).toBe("abc123");
    expect(extractRawSlug("https://news.sky.com/story/some-title-13627177")).toBe("some-title-13627177");
  });

  it("strips query and fragment beforeslugging and uses the canonical full URL", () => {
    expect(extractRawSlug("https://example.com/story/abc123?utm=1")).toBe("abc123");
    expect(extractRawSlug("https://example.com/story/abc123#comments")).toBe("abc123");
    expect(slugForLink("https://example.com/story/abc123#top")).toBe(
      shortSlug("https://example.com/story/abc123"),
    );
    expect(slugForLink("https://example.com/story/abc123/?utm=1")).toBe(
      shortSlug("https://example.com/story/abc123"),
    );
    expect(canonicalSlugForLink("https://example.com/story/abc123")).toBe(
      slugForLink("https://example.com/story/abc123"),
    );
  });

  it("different publishers with the same final URL segment get distinct slugs", () => {
    const a = slugForLink("https://bbc.co.uk/news/articles/abc123");
    const b = slugForLink("https://guardian.com/world/2026/abc123");
    expect(a).not.toBe(b);
    // Legacy identity compatibility helper still hashes only the segment.
    expect(legacySlugForLink("https://bbc.co.uk/news/articles/abc123")).toBe(shortSlug("abc123"));
  });

  it("treats trailing-slash paths consistently for canonical slugs", () => {
    expect(extractRawSlug("https://site.com/news/")).toBe("");
    const a = slugForLink("https://site.com/news/");
    const b = slugForLink("https://other.com/news/");
    expect(a).toBe(shortSlug("https://site.com/news"));
    expect(a).not.toBe(b);
    expect(a).not.toBe(shortSlug("news"));
  });

  it("builds a 12-char sha1 slug", () => {
    const slug = shortSlug("abc123");
    expect(slug).toMatch(/^[0-9a-f]{12}$/);
    expect(slug).toBe(shortSlug("abc123"));
    expect(slug).not.toBe(shortSlug("abc124"));
  });
});

describe("fetcher description cleaning", () => {
  it("strips tags, maps block tags to newlines, trims suffixes", () => {
    const raw = "<p>First para</p><p>Second para</p>Continue reading...";
    expect(cleanDescription(raw, ["Continue reading..."])).toBe("First para\n\nSecond para");
    expect(cleanDescription("<p>Hello <b>world</b></p>")).toBe("Hello world");
    expect(cleanDescription("Line one<br/>Line two<li>Item</li>")).toBe("Line one\nLine two\nItem");
  });

  it("decodes named and numeric html entities", () => {
    expect(decodeEntities("Tom &amp; Jerry &#39;quote&#39; &rsquo; &nbsp; &#x2014;")).toBe("Tom & Jerry 'quote' \u2019   \u2014");
  });

  it("leaves out-of-range or NUL numeric entities untouched instead of throwing", () => {
    expect(decodeEntities("bad &#x110000; and &#999999999; and &#0; ok &amp;")).toBe(
      "bad &#x110000; and &#999999999; and &#0; ok &",
    );
  });

  it("decodes entities in cleaned descriptions and caps length", () => {
    expect(cleanDescription("<p>A &amp; B &quot;quoted&quot;</p>")).toBe('A & B "quoted"');
    const long = cleanDescription("x".repeat(20_000));
    expect(long.length).toBeLessThanOrEqual(8_000);
  });
});

describe("fetchFeed parsing fixtures", () => {
  const recent = new Date(Date.now() - 60 * 60 * 1000).toUTCString();
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000).toUTCString();

  it("parses BBC items, skips stale/invalid/missing-title items, upscales thumbnail", async () => {
    const xml = `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
  <item>
    <title>Big &amp; news</title>
    <link>https://www.bbc.co.uk/news/articles/abc123?at_medium=RSS</link>
    <description>Hello &amp; welcome</description>
    <pubDate>${recent}</pubDate>
    <thumbnail url="https://ichef.bbci.co.uk/news/standard/240/cpsprodpb/img.jpg"/>
  </item>
  <item>
    <title>Old news</title>
    <link>https://www.bbc.co.uk/news/articles/old111</link>
    <description>Old</description>
    <pubDate>${old}</pubDate>
  </item>
  <item>
    <title>No date</title>
    <link>https://www.bbc.co.uk/news/articles/date11</link>
    <description>Bad date</description>
    <pubDate>not a date</pubDate>
  </item>
  <item>
    <title></title>
    <link>https://www.bbc.co.uk/news/articles/notitl</link>
    <description>No title</description>
    <pubDate>${recent}</pubDate>
  </item>
  <item>
    <title>Bad link</title>
    <link>javascript:alert(1)</link>
    <description>Bad link</description>
    <pubDate>${recent}</pubDate>
  </item>
</channel></rss>`;
    const items = await fetchFeed(bbcFeed, fakeFetch(xml));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: "Big & news",
      slug: canonicalSlugForLink("https://www.bbc.co.uk/news/articles/abc123?at_medium=RSS"),
      legacySlug: shortSlug("abc123"),
      description: "Hello & welcome",
      source: "BBC",
      category: "world",
      thumbnail: "https://ichef.bbci.co.uk/news/standard/1440/cpsprodpb/img.jpg",
    });
  });

  it("parses Guardian items with CDATA html and last media content", async () => {
    const xml = `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/" xmlns:dc="http://purl.org/dc/elements/1.1/"><channel>
  <item>
    <title>Guardian story</title>
    <link>https://www.theguardian.com/world/2026/dec/23/guardian-story</link>
    <description><![CDATA[<p>First &amp; best</p><p>Second para</p>Continue reading...]]></description>
    <pubDate>${recent}</pubDate>
    <media:content url="https://i.guim.co.uk/small.jpg"/>
    <media:content url="https://i.guim.co.uk/large.jpg"/>
  </item>
</channel></rss>`;
    const items = await fetchFeed(guardianFeed, fakeFetch(xml));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: "Guardian story",
      slug: canonicalSlugForLink("https://www.theguardian.com/world/2026/dec/23/guardian-story"),
      legacySlug: shortSlug("guardian-story"),
      description: "First & best\n\nSecond para",
      thumbnail: "https://i.guim.co.uk/large.jpg",
    });
  });

  it("parses Sky News items and upscales thumbnail", async () => {
    const xml = `<?xml version="1.0"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel>
  <item>
    <title>Sky story</title>
    <link>https://news.sky.com/story/some-title-13627177</link>
    <description>Sky &rsquo;s text</description>
    <pubDate>${recent}</pubDate>
    <thumbnail url="https://e3.365dm.com/26/12/240/sky.jpg"/>
  </item>
</channel></rss>`;
    const items = await fetchFeed(skyFeed, fakeFetch(xml));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      title: "Sky story",
      slug: canonicalSlugForLink("https://news.sky.com/story/some-title-13627177"),
      legacySlug: shortSlug("some-title-13627177"),
      description: "Sky \u2019s text",
      thumbnail: "https://e3.365dm.com/26/12/1440/sky.jpg",
    });
  });

  it("throws on non-OK feed response", async () => {
    const badFetch = (async () => new Response("nope", { status: 403 })) as unknown as typeof fetch;
    await expect(fetchFeed(bbcFeed, badFetch)).rejects.toThrow("http status 403");
  });
});

describe("saveNewsItems", () => {
  const baseItem = (slug: string): NewsItem => ({
    title: "Title",
    link: `https://example.com/${slug}`,
    slug,
    legacySlug: slug,
    description: "Desc",
    publishedAt: new Date("2026-12-24T10:00:00Z"),
    source: "BBC",
    thumbnail: "",
    category: "world",
  });

  it("counts saved, skipped duplicates and errors", async () => {
    sendMock.mockReset();
    const conditional = Object.assign(new Error("exists"), { name: "ConditionalCheckFailedException" });
    sendMock
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(conditional)
      .mockRejectedValueOnce(new Error("ddb down"));

    const result = await saveNewsItems("NewsbotData", [baseItem("a"), baseItem("b"), baseItem("c")]);
    expect(result.saved).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("c:");
    expect(sendMock).toHaveBeenCalledTimes(3);

    const firstCall = sendMock.mock.calls[0][0];
    expect(firstCall.input.ConditionExpression).toBe("attribute_not_exists(slug)");
    expect(firstCall.input.Item).toMatchObject({
      slug: "a",
      posted: "draft",
      status: "draft",
      publishedAt: "2026-12-24T10:00:00Z",
    });
  });

  it("skips an item when its legacy segment-hashed slug already exists", async () => {
    sendMock.mockReset();
    sendMock
      .mockResolvedValueOnce({ Item: { slug: "oldoldoldold" } }) // legacy GetItem hit
      .mockResolvedValueOnce({}); // canonical Put
    const item = {
      ...baseItem("newnewnewnew"),
      link: "https://example.com/story/newnewnewnew",
      legacySlug: "oldoldoldold",
    };
    const result = await saveNewsItems("NewsbotData", [
      item,
      {
        ...baseItem("nextnextnext"),
        link: "https://example.com/story/nextnextnext",
        legacySlug: "nextnextnext",
      },
    ]);
    expect(result.saved).toBe(1);
    expect(result.skipped).toBe(1);
    expect(sendMock.mock.calls[0][0].input.Key).toEqual({ slug: "oldoldoldold" });
  });
});

import { isPrivateIp } from "../src/ai/text.js";

describe("SSRF address checks", () => {
  it("blocks private IPv4 and IPv6 ranges", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "172.16.0.1", "192.168.1.1", "169.254.169.254"]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
    for (const ip of ["::1", "::", "fe80::1", "fe90::1", "febf::1", "fc00::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::127.0.0.1"]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });

  it("allows public addresses", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111", "2a00:1450:4001::1"]) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });
});
