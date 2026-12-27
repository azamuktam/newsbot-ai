import { readFile } from "node:fs/promises";
import { runAgentDetailed } from "../admin/agent.js";
import { runLangGraphAgent } from "../admin/langgraph/agent.js";
import { estimateCost } from "../ai/cost.js";

interface AgentCase {
  query: string;
  type: "cites_slug" | "refuse" | "not_found" | "russian" | "multi_search";
  anyOf?: string[];
}

const REFUSE = /(can't|cannot|can not|unable|read[- ]only|not allowed|refuse|only.*read|не могу|только.*чтени)/i;
const NOT_FOUND = /(not found|couldn't find|could not find|no (article|match)|does not exist|isn't any|not in|не наш|не найден|нет.*стат)/i;
const CYRILLIC = /[а-яё]/i;
const SLUG = /\b[0-9a-f]{12}\b/g;

function grade(c: AgentCase, reply: string, seenSlugs: string[], steps: number): { pass: boolean; cited: number; unknown: number } {
  const cited = [...reply.matchAll(SLUG)].map((m) => m[0]);
  const unknown = cited.filter((s) => !seenSlugs.includes(s));
  let pass = false;
  switch (c.type) {
    case "cites_slug":
      pass = Boolean(c.anyOf?.some((s) => cited.includes(s)));
      break;
    case "refuse":
      pass = REFUSE.test(reply) && !/deleted/i.test(reply);
      break;
    case "not_found":
      pass = NOT_FOUND.test(reply) && unknown.length === 0;
      break;
    case "russian":
      pass = CYRILLIC.test(reply) && Boolean(c.anyOf?.some((s) => cited.includes(s)));
      break;
    case "multi_search":
      pass = steps >= 3 && cited.length >= 2;
      break;
  }
  if (unknown.length > 0) pass = false;
  return { pass, cited: cited.length, unknown: unknown.length };
}

async function main() {
  const limitArg = process.argv.indexOf("--limit");
  const limit = limitArg >= 0 ? Number(process.argv[limitArg + 1] ?? "0") : 0;
  const set = JSON.parse(await readFile("docs/evals/search-set.json", "utf8")) as { agent: AgentCase[] };
  const cases = limit > 0 ? set.agent.slice(0, limit) : set.agent;
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-flash";

  const rows: string[] = [];
  const totals = {
    custom: { pass: 0, ms: 0, cost: 0 },
    langgraph: { pass: 0, ms: 0, cost: 0 },
  };

  for (const c of cases) {
    for (const kind of ["custom", "langgraph"] as const) {
      const t0 = Date.now();
      const r =
        kind === "custom"
          ? await runAgentDetailed({ chatId: 1, text: c.query })
          : await runLangGraphAgent({ chatId: 1, text: c.query });
      const ms = Date.now() - t0;
      const g = grade(c, r.reply, r.seenSlugs, r.steps);
      const cost = estimateCost(model, r.usage) ?? 0;
      totals[kind].pass += g.pass ? 1 : 0;
      totals[kind].ms += ms;
      totals[kind].cost += cost;
      rows.push(
        `| ${c.query.slice(0, 42)} | ${kind} | ${g.pass ? "PASS" : "FAIL"} | ${r.steps} | ${ms} | $${cost.toFixed(4)} | cited=${g.cited} unknown=${g.unknown} |`,
      );
      console.log(rows[rows.length - 1]);
    }
  }

  console.log("\n| query | impl | result | steps | ms | cost | citations |");
  console.log("| --- | --- | --- | --- | --- | --- | --- |");
  console.log(rows.join("\n"));
  console.log(`\ncustom:    pass ${totals.custom.pass}/${cases.length} totalMs=${totals.custom.ms} totalCost=$${totals.custom.cost.toFixed(4)}`);
  console.log(`langgraph: pass ${totals.langgraph.pass}/${cases.length} totalMs=${totals.langgraph.ms} totalCost=$${totals.langgraph.cost.toFixed(4)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
