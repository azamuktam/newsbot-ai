import { parseEmbedding } from "../dedup/dedup.js";
import { createPool, semanticSearch, DATABASE_URL } from "../rag/pgvector.js";
import { topK } from "../utils/cosine.js";

async function main() {
  const pool = createPool();
  const { rows } = await pool.query(
    "SELECT slug, category, published_at, title, link, embedding::text AS embedding FROM articles ORDER BY published_at DESC LIMIT 2000",
  );
  if (rows.length === 0) {
    console.log("no rows in pgvector - run npm run pg:load first");
    await pool.end();
    return;
  }

  const vectors = rows.map((row) => parseEmbedding(row.embedding) as number[]);
  const queries = [0, Math.floor(rows.length / 2), rows.length - 1];

  for (const qi of queries) {
    const queryVec = vectors[qi];
    const q = rows[qi];

    const t0 = performance.now();
    const brute = topK(queryVec, vectors, 5);
    const bruteMs = performance.now() - t0;

    const t1 = performance.now();
    const pgHits = await semanticSearch(pool, queryVec, { limit: 5 });
    const pgMs = performance.now() - t1;

    const bruteSlugs = brute.map((hit) => rows[hit.index].slug);
    const pgSlugs = pgHits.map((hit) => hit.slug);
    const overlap = pgSlugs.filter((slug) => bruteSlugs.includes(slug)).length;

    console.log(`query ${q.slug} (${q.title.slice(0, 55)})`);
    console.log(`  brute: ${bruteMs.toFixed(2)}ms top5=${bruteSlugs.join(",")}`);
    console.log(`  pg:    ${pgMs.toFixed(2)}ms top5=${pgSlugs.map((s, i) => `${s}:${pgHits[i].similarity.toFixed(3)}`).join(",")}`);
    console.log(`  overlap ${overlap}/5 | corpus ${rows.length}`);
  }

  await pool.end();
}

main().catch((err) => {
  console.error(err);
  console.error("DATABASE_URL:", DATABASE_URL);
  process.exit(1);
});
