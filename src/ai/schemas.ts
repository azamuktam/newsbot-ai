import { z } from "zod";

export const ScoreResult = z.object({
  score: z.number().int().min(0).max(100),
});
export type ScoreResult = z.infer<typeof ScoreResult>;

export const Summary = z.object({
  headline: z.string().min(1).max(120),
  summary: z.string().min(1).max(600),
  headlineRu: z.string().min(1).max(120),
  summaryRu: z.string().min(1).max(600),
});
export type Summary = z.infer<typeof Summary>;
