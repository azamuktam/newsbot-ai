import { createPool, LOCAL_DATABASE_URL, type DbAdapter } from "./sql.js";

export { createPool };
export const DATABASE_URL = LOCAL_DATABASE_URL;

export interface VectorRow {
  slug: string;
  category: string;
  status?: string | null;
  publishedAt: string;
  title: string;
  description?: string | null;
  link?: string;
  embedding: number[];
}

export interface SearchHit {
  slug: string;
  title: string;
  link?: string;
  category: string;
  status?: string | null;
  publishedAt: string;
  similarity: number;
}

export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

export async function ensureSchema(pool: DbAdapter): Promise<void> {
  await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
  await pool.query(`
    CREATE TABLE IF NOT EXISTS articles (
      slug text PRIMARY KEY,
      category text NOT NULL,
      status text,
      published_at timestamptz NOT NULL,
      title text NOT NULL,
      description text,
      link text,
      embedding vector(1536) NOT NULL
    )
  `);
  await pool.query(
    "CREATE INDEX IF NOT EXISTS articles_embedding_hnsw ON articles USING hnsw (embedding vector_cosine_ops)",
  );
  await pool.query("ALTER TABLE articles ADD COLUMN IF NOT EXISTS description text");
  await pool.query("ALTER TABLE articles ADD COLUMN IF NOT EXISTS status text");
  await pool.query(
    "CREATE INDEX IF NOT EXISTS articles_fts ON articles USING gin (to_tsvector('english', title || ' ' || coalesce(description, '')))",
  );
  await pool.query(
    "CREATE INDEX IF NOT EXISTS articles_category_published ON articles (category, published_at DESC)",
  );
}

export async function upsertVectors(pool: DbAdapter, rows: VectorRow[]): Promise<number> {
  let inserted = 0;

  for (const row of rows) {
    await pool.query(
      `INSERT INTO articles (slug, category, status, published_at, title, description, link, embedding)
       VALUES ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8::vector)
       ON CONFLICT (slug) DO UPDATE SET
         category = EXCLUDED.category,
         status = EXCLUDED.status,
         published_at = EXCLUDED.published_at,
         title = EXCLUDED.title,
         description = EXCLUDED.description,
         link = EXCLUDED.link,
         embedding = EXCLUDED.embedding`,
      [
        row.slug,
        row.category,
        row.status ?? null,
        row.publishedAt,
        row.title,
        row.description ?? null,
        row.link ?? null,
        toVectorLiteral(row.embedding),
      ],
    );
    inserted++;
  }

  return inserted;
}

export interface SearchOptions {
  limit?: number;
  category?: string;
  status?: string;
  since?: string;
  deadline?: number;
}

export async function semanticSearch(
  pool: DbAdapter,
  queryVector: number[],
  options: SearchOptions = {},
): Promise<SearchHit[]> {
  const limit = options.limit ?? 5;
  const params: unknown[] = [toVectorLiteral(queryVector)];
  const filters: string[] = [];

  if (options.category) {
    params.push(options.category);
    filters.push(`category = $${params.length}`);
  }
  if (options.status) {
    params.push(options.status);
    filters.push(`status = $${params.length}`);
  }
  if (options.since) {
    params.push(options.since);
    filters.push(`published_at >= $${params.length}::timestamptz`);
  }

  params.push(limit);
  const where = filters.length > 0 ? `WHERE ${filters.join(" AND ")}` : "";

  const { rows } = await pool.query(
    `SELECT slug, title, link, category, status, published_at,
            1 - (embedding <=> $1::vector) AS similarity
     FROM articles
     ${where}
     ORDER BY embedding <=> $1::vector
     LIMIT $${params.length}`,
    params,
    { deadline: options.deadline },
  );

  return rows.map((row) => ({
    slug: row.slug,
    title: row.title,
    link: row.link ?? undefined,
    category: row.category,
    status: row.status ?? null,
    publishedAt: new Date(row.published_at).toISOString(),
    similarity: Number(row.similarity),
  }));
}
