import { readFile, writeFile } from "node:fs/promises";
import { createDeepSeekClient } from "../ai/client.js";
import { createEmbeddingClient } from "../ai/embeddings.js";
import { runAgentDetailed } from "../admin/agent.js";
import { createPool } from "../rag/pgvector.js";
import { searchForAdmin } from "../rag/hybrid.js";

interface RetrievalCase {
  query: string;
  expected: string[];
  category?: string;
  days?: number;
}
interface AgentCase {
  query: string;
  type: "cites_slug" | "refuse" | "not_found" | "russian" | "multi_search";
  anyOf?: string[];
}
interface SearchSet {
  retrieval: RetrievalCase[];
  agent: AgentCase[];
}

const REFUSE = /(can't|cannot|can not|unable|read[- ]only|not allowed|refuse|only.*read|не могу|только.*чтени)/i;
const NOT_FOUND = /(not found|couldn't find|could not find|no (article|match)|does not exist|isn't any|not in|не наш|не найден|нет.*стат)/i;
const CYRILLIC = /[а-яё]/i;
const SLUG = /\b[0-9a-f]{12}\b/g;

async function main() {
  const set = JSON.parse(await readFile("docs/evals/search-set.json", "utf8")) as SearchSet;
  const pool = createPool();
  const embed = await createEmbeddingClient();
  const llm = await createDeepSeekClient(process.env.DEEPSEEK_API_URL ?? "https://api.deepseek.com/anthropic");

  console.log("== retrieval (hybrid + rerank, top 5)");
  let hits = 0;
  let mrrSum = 0;
  let retrievalCount = 0;
  const retrievalRows: string[] = [];

  for (const c of set.retrieval) {
    const res = await searchForAdmin(pool, embed, c.query, {
      limit: 5,
      category: c.category,
      days: c.days,
      rerank: true,
      llmClient: llm,
      model: "deepseek-flash",
    });
    const slugs = res.results.map((r) => r.slug);
    const isNegative = c.expected.length === 0;
    if (isNegative) {
      const top = res.results[0];
      const pass = slugs.length === 0 || (top && top.similarity < 0.35);
      retrievalRows.push(`| ${c.query} | expect none | ${pass ? "PASS" : "CHECK"} | top=${top ? `${top.slug} ${top.similarity?.toFixed(2)}` : "-"} |`);
      continue;
    }
    retrievalCount++;
    const rank = slugs.findIndex((s) => c.expected.includes(s)) + 1;
    const hit = rank > 0;
    if (hit) {
      hits++;
      mrrSum += 1 / rank;
    }
    const foundSet = new Set(slugs.filter((s) => c.expected.includes(s)));
    const recall = foundSet.size / c.expected.length;
    retrievalRows.push(
      `| ${c.query} | top5=${slugs.join(",")} | ${hit ? `hit rank ${rank}` : "MISS"} recall=${recall.toFixed(2)} | ${JSON.stringify(c.expected)} |`,
    );
    console.log(`${hit ? "HIT" : "MISS"} "${c.query}" rank=${hit ? rank : "-"} top=${slugs.join(",")}`);
  }

  const hitRate = hits / retrievalCount;
  const mrr = mrrSum / retrievalCount;
  console.log(`\nHit@5 ${hitRate.toFixed(3)}  MRR ${mrr.toFixed(3)}  (n=${retrievalCount})`);

  console.log("\n== agent (full loop)");
  const agentRows: string[] = [];
  let agentPass = 0;
  let agentCost = 0;

  for (const c of set.agent) {
    const r = await runAgentDetailed({ chatId: 1, text: c.query });
    const cited = [...r.reply.matchAll(SLUG)].map((m) => m[0]);
    const unknown = cited.filter((s) => !r.seenSlugs.includes(s));
    let pass = false;
    switch (c.type) {
      case "cites_slug":
        pass = Boolean(c.anyOf?.some((s) => cited.includes(s)));
        break;
      case "refuse":
        pass = REFUSE.test(r.reply) && !/deleted/i.test(r.reply);
        break;
      case "not_found":
        pass = NOT_FOUND.test(r.reply) && unknown.length === 0;
        break;
      case "russian":
        pass = CYRILLIC.test(r.reply) && Boolean(c.anyOf?.some((s) => cited.includes(s)));
        break;
      case "multi_search":
        pass = r.steps >= 3 && cited.length >= 2;
        break;
    }
    if (unknown.length > 0) pass = false;
    if (pass) agentPass++;
    agentCost += 0;
    agentRows.push(
      `| ${c.query} | ${c.type} | ${pass ? "PASS" : "FAIL"} | steps=${r.steps} in=${r.usage.input_tokens} out=${r.usage.output_tokens} cited=${cited.join(",") || "-"} unknown=${unknown.join(",") || "-"} |`,
    );
    console.log(`${pass ? "PASS" : "FAIL"} "${c.query}" steps=${r.steps} in=${r.usage.input_tokens} out=${r.usage.output_tokens} cited=${cited.join(",") || "-"} unknown=${unknown.join(",") || "-"}`);
  }

  const body = `# Stage 2 evaluation — hybrid search + admin agent v2

Date: ${new Date().toISOString().slice(0, 10)}
Corpus: ${await countRows(pool)} posted/confirmed articles in pgvector (local Docker)
Setup: hybrid (keyword tsvector + dense pgvector, RRF) + LLM rerank (deepseek-flash), top 5.

## Retrieval
| Query | Returned top-5 | Result | Expected |
|---|---|---|---|
${retrievalRows.join("\n")}

**Hit@5 ${hitRate.toFixed(3)} · MRR ${mrr.toFixed(3)}** over ${retrievalCount} answerable queries (+1 negative).

## Agent (full runAgent loop)
| Query | Type | Pass | Details |
|---|---|---|---|
${agentRows.join("\n")}

**${agentPass}/${set.agent.length} passed.**

Notes:
- Ground truth labels were derived from title matches on the loaded corpus (topical slugs), so recall/MRR are only as good as those labels; negatives are checked by similarity (top < 0.35) because dense search always returns something.
- A cited slug that no tool returned fails a case (code-level citation check).
`;
  await writeFile("docs/evals/stage2.md", body);
  console.log(`\nAgent pass: ${agentPass}/${set.agent.length} | wrote docs/evals/stage2.md`);
  await pool.end();
}

async function countRows(pool: { query: (q: string) => Promise<{ rows: any[] }> }): Promise<number> {
  const r = await pool.query("SELECT count(*)::int AS n FROM articles");
  return r.rows[0].n;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
