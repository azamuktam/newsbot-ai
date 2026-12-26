import { cosineSimilarity } from "../utils/cosine.js";

export const SIMILARITY_THRESHOLD = 0.7;

export interface Candidate {
  slug: string;
  embedding: string;
}

export interface DuplicateMatch<T extends Candidate> {
  article: T;
  similarity: number;
}

export function parseEmbedding(raw: string): number[] | null {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    if (!parsed.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
    return parsed as number[];
  } catch {
    return null;
  }
}

export function findDuplicate<T extends Candidate>(
  newVector: number[],
  posted: T[],
  threshold = SIMILARITY_THRESHOLD,
): DuplicateMatch<T> | null {
  let best: DuplicateMatch<T> | null = null;

  for (const article of posted) {
    const vector = parseEmbedding(article.embedding);
    if (!vector || vector.length !== newVector.length) continue;

    const similarity = cosineSimilarity(newVector, vector);
    if (similarity >= threshold && (!best || similarity > best.similarity)) {
      best = { article, similarity };
    }
  }

  return best;
}
