import { createPool, ensureSchema } from "../rag/pgvector.js";

const pool = createPool();
try {
  await ensureSchema(pool);
  console.log("pgvector schema migration complete");
} finally {
  await pool.end().catch(() => {});
}
