import { describe, it, expect } from "vitest";
import { aggregateUsage, parseTrace } from "../src/admin/usage.js";

const t1 = JSON.stringify({
  traceId: "a",
  name: "admin.agent",
  durationMs: 4000,
  spans: [
    { name: "llm.step1", durationMs: 700, attrs: { ok: true } },
    { name: "tool.semantic_search", durationMs: 2500, attrs: { ok: true } },
    { name: "llm.step2", durationMs: 800, attrs: { ok: true } },
  ],
  costUsd: 0.001,
  steps: 2,
});
const t2 = JSON.stringify({
  traceId: "b",
  name: "post.article",
  durationMs: 1200,
  spans: [{ name: "send", durationMs: 400, attrs: { ok: true } }],
  outcome: "error",
});

describe("usage report", () => {
  it("parses a TRACE log line and ignores other lines", () => {
    expect(parseTrace(`2026-01-01 INFO TRACE ${t1}`)?.name).toBe("admin.agent");
    expect(parseTrace("plain log line")).toBeNull();
    expect(parseTrace("TRACE not-json")).toBeNull();
  });

  it("aggregates cost, latency, errors and per-tool time", () => {
    const traces = [parseTrace(`TRACE ${t1}`)!, parseTrace(`TRACE ${t2}`)!];
    const s = aggregateUsage(traces);
    expect(s.traces).toBe(2);
    expect(s.totalCostUsd).toBe(0.001);
    expect(s.avgCostUsd).toBe(0.0005);
    expect(s.maxMs).toBe(4000);
    expect(s.errors).toBe(1);
    const admin = s.byName.find((b) => b.name === "admin.agent")!;
    expect(admin.count).toBe(1);
    expect(admin.tools).toEqual([{ name: "tool.semantic_search", count: 1, avgMs: 2500 }]);
    expect(admin.p50Ms).toBe(4000);
  });

  it("handles zero traces", () => {
    const s = aggregateUsage([]);
    expect(s.traces).toBe(0);
    expect(s.avgCostUsd).toBe(0);
    expect(s.maxMs).toBe(0);
  });
});
