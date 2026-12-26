import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

interface Span {
  name: string;
  durationMs: number;
  attrs?: { ok?: boolean; error?: string };
}
interface TraceLine {
  traceId: string;
  name: string;
  durationMs: number;
  spans: Span[];
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number };
  costUsd?: number | null;
  steps?: number;
  model?: string;
  outcome?: string;
}

function loadTraces(): TraceLine[] {
  const args = process.argv.slice(2);
  const cwIdx = args.indexOf("--cloudwatch");
  if (cwIdx >= 0) {
    const minutes = args[cwIdx + 1] ?? "1440";
    const logGroup = args[cwIdx + 2];
    if (!logGroup) throw new Error("usage: report --cloudwatch <minutes> <logGroup>");
    const startMs = Date.now() - Number(minutes) * 60 * 1000;
    const out = execFileSync(
      "aws",
      [
        "logs", "filter-log-events",
        "--log-group-name", logGroup,
        "--start-time", String(startMs),
        "--filter-pattern", "TRACE",
        "--region", process.env.AWS_REGION ?? "us-east-1",
        "--query", "events[].message",
        "--output", "json",
      ],
      { encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
    );
    const messages = JSON.parse(out) as string[];
    return messages
      .filter((m) => m.includes("\"traceId\""))
      .map((m) => JSON.parse(m.replace(/^.*?TRACE\s*/, "")) as TraceLine);
  }

  const file = args[0] ?? process.env.TRACE_LOG_FILE ?? "workspace/traces.jsonl";
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  return lines.map((line) => JSON.parse(line.replace(/^.*?TRACE\s*/, "")) as TraceLine);
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function main() {
  const traces = loadTraces();
  if (traces.length === 0) {
    console.log("no traces found");
    return;
  }

  const byName = new Map<string, TraceLine[]>();
  for (const t of traces) byName.set(t.name, [...(byName.get(t.name) ?? []), t]);

  console.log(`${traces.length} traces from ${traces[0].traceId ? "sink" : "logs"}\n`);
  for (const [name, list] of byName) {
    const costs = list.map((t) => t.costUsd ?? 0);
    const totalCost = costs.reduce((a, b) => a + b, 0);
    const durations = list.map((t) => t.durationMs);
    const failed = list.filter((t) => t.outcome === "error");
    const steps = list.filter((t) => typeof t.steps === "number").map((t) => t.steps as number);
    console.log(`== ${name} (n=${list.length})`);
    console.log(`  cost: total $${totalCost.toFixed(4)} | avg $${(totalCost / list.length).toFixed(4)} | max $${Math.max(...costs).toFixed(4)}`);
    console.log(`  latency: p50 ${percentile(durations, 50)}ms | p95 ${percentile(durations, 95)}ms | max ${Math.max(...durations)}ms`);
    if (steps.length > 0) console.log(`  steps: avg ${(steps.reduce((a, b) => a + b, 0) / steps.length).toFixed(1)} | max ${Math.max(...steps)}`);
    if (failed.length > 0) console.log(`  errors: ${failed.length}`);

    const toolDurations = new Map<string, number[]>();
    for (const t of list) {
      for (const s of t.spans) {
        if (!s.name.startsWith("tool.")) continue;
        toolDurations.set(s.name, [...(toolDurations.get(s.name) ?? []), s.durationMs]);
      }
    }
    for (const [tool, ds] of toolDurations) {
      console.log(`  ${tool}: avg ${Math.round(ds.reduce((a, b) => a + b, 0) / ds.length)}ms, n=${ds.length}`);
    }
    console.log();
  }
}

main();
