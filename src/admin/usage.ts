import { CloudWatchLogsClient, DescribeLogGroupsCommand, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";

export interface TraceSpan {
  name: string;
  durationMs: number;
  attrs?: { ok?: boolean };
}

export interface TraceLine {
  traceId: string;
  name: string;
  durationMs: number;
  spans: TraceSpan[];
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number };
  costUsd?: number | null;
  steps?: number;
  outcome?: string;
}

export function parseTrace(message: string): TraceLine | null {
  const idx = message.indexOf("TRACE ");
  if (idx === -1) return null;
  try {
    const parsed = JSON.parse(message.slice(idx + 6)) as TraceLine;
    if (!parsed || typeof parsed.name !== "string" || typeof parsed.durationMs !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

export interface UsageSummary {
  traces: number;
  totalCostUsd: number;
  avgCostUsd: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  errors: number;
  byName: {
    name: string;
    count: number;
    totalCostUsd: number;
    avgCostUsd: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
    errors: number;
    tools: { name: string; count: number; avgMs: number }[];
  }[];
}

export function aggregateUsage(traces: TraceLine[]): UsageSummary {
  const durations = traces.map((t) => t.durationMs);
  const costs = traces.map((t) => t.costUsd ?? 0);
  const totalCost = costs.reduce((a, b) => a + b, 0);
  const byNameMap = new Map<string, TraceLine[]>();
  for (const t of traces) byNameMap.set(t.name, [...(byNameMap.get(t.name) ?? []), t]);

  const byName = [...byNameMap.entries()].map(([name, list]) => {
    const ds = list.map((t) => t.durationMs);
    const cs = list.map((t) => t.costUsd ?? 0);
    const total = cs.reduce((a, b) => a + b, 0);
    const toolMap = new Map<string, number[]>();
    for (const t of list) {
      for (const s of t.spans ?? []) {
        if (!s.name.startsWith("tool.")) continue;
        toolMap.set(s.name, [...(toolMap.get(s.name) ?? []), s.durationMs]);
      }
    }
    return {
      name,
      count: list.length,
      totalCostUsd: round(total),
      avgCostUsd: round(total / list.length),
      p50Ms: percentile(ds, 50),
      p95Ms: percentile(ds, 95),
      maxMs: Math.max(...ds),
      errors: list.filter((t) => t.outcome === "error").length,
      tools: [...toolMap.entries()].map(([tn, tds]) => ({
        name: tn,
        count: tds.length,
        avgMs: Math.round(tds.reduce((a, b) => a + b, 0) / tds.length),
      })),
    };
  });

  return {
    traces: traces.length,
    totalCostUsd: round(totalCost),
    avgCostUsd: traces.length ? round(totalCost / traces.length) : 0,
    p50Ms: percentile(durations, 50),
    p95Ms: percentile(durations, 95),
    maxMs: durations.length ? Math.max(...durations) : 0,
    errors: traces.filter((t) => t.outcome === "error").length,
    byName,
  };
}

function round(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

const LOG_PREFIX = "/aws/lambda/newsbot-admin-";

export async function getUsageReport(
  hours = 24,
  client?: CloudWatchLogsClient,
  budgetMs = 15_000,
): Promise<UsageSummary & { hours: number; truncated: boolean }> {
  const started = Date.now();
  const timeLeft = () => budgetMs - (Date.now() - started);
  const cw = client ?? new CloudWatchLogsClient({});
  const startTime = Date.now() - hours * 60 * 60 * 1000;
  const groups: string[] = [];
  let truncated = false;
  let nextToken: string | undefined;
  do {
    if (timeLeft() <= 0) {
      truncated = true;
      break;
    }
    const out = await cw.send(
      new DescribeLogGroupsCommand({ logGroupNamePrefix: LOG_PREFIX, nextToken }),
    );
    for (const g of out.logGroups ?? []) if (g.logGroupName) groups.push(g.logGroupName);
    nextToken = out.nextToken;
  } while (nextToken && groups.length < 20);

  const traces: TraceLine[] = [];
  for (const logGroupName of groups) {
    if (timeLeft() <= 0) {
      truncated = true;
      break;
    }
    let token: string | undefined;
    let pages = 0;
    do {
      if (timeLeft() <= 0) {
        truncated = true;
        break;
      }
      const out = await cw.send(
        new FilterLogEventsCommand({
          logGroupName,
          startTime,
          filterPattern: "TRACE",
          limit: 200,
          nextToken: token,
        }),
      );
      for (const e of out.events ?? []) {
        const t = e.message ? parseTrace(e.message) : null;
        if (t) traces.push(t);
      }
      token = out.nextToken;
      pages++;
    } while (token && pages < 4);
  }

  return { hours, truncated, ...aggregateUsage(traces) };
}
