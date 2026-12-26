import type { DbAdapter } from "../rag/sql.js";
import { SIMILARITY_THRESHOLD } from "./dedup.js";
import { toVectorLiteral } from "../rag/pgvector.js";

export interface PgDuplicate {
  slug: string;
  title: string;
  link?: string;
  publishedAt: string;
  similarity: number;
}

export interface PgDuplicateOptions {
  threshold?: number;
  hours?: number;
  excludeSlug?: string;
  overfetch?: number;
}

const OVERFETCH = 50;

export async function findRecentDuplicate(
  pool: DbAdapter,
  queryVector: number[],
  category: string,
  options: PgDuplicateOptions = {},
): Promise<PgDuplicate | null> {
  const threshold = options.threshold ?? SIMILARITY_THRESHOLD;
  const hours = options.hours ?? 24;
  const overfetch = options.overfetch ?? OVERFETCH;

  const params: unknown[] = [toVectorLiteral(queryVector), category, hours, overfetch];
  let exclude = "";
  if (options.excludeSlug) {
    params.push(options.excludeSlug);
    exclude = `AND slug <> $${params.length}`;
  }

  // ANN finds nearest vectors first; the date/category filter runs afterwards,
  // so over-fetch to reduce the chance a filtered-out neighbor hides a real match.
  const { rows } = await pool.query(
    `SELECT slug, title, link, published_at, 1 - (embedding <=> $1::vector) AS similarity
     FROM articles
     WHERE category = $2
       AND status = 'confirmed'
       AND published_at >= now() - ($3::int * interval '1 hour')
       ${exclude}
     ORDER BY embedding <=> $1::vector
     LIMIT $4`,
    params,
  );

  for (const row of rows) {
    const similarity = Number(row.similarity);
    if (similarity >= threshold) {
      return {
        slug: row.slug,
        title: row.title,
        link: row.link ?? undefined,
        publishedAt: new Date(row.published_at).toISOString(),
        similarity,
      };
    }
  }

  return null;
}
