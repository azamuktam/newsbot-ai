import { readFile } from "node:fs/promises";
import path from "node:path";
import { createDeepSeekClient } from "../ai/client.js";
import { scoreContent } from "../ai/score.js";
import { estimateCost, formatCost, formatUsage } from "../ai/cost.js";

const DEFAULT_PROMPT = "You are a world news assessor. Rate how important this news is (0-100).";

async function main() {
  const file = process.argv[2] ?? "article.txt";
  const content = await readFile(path.resolve("workspace", file), "utf8");

  const client = await createDeepSeekClient(
    process.env.DEEPSEEK_API_URL ?? "https://api.deepseek.com/anthropic",
  );
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-flash";
  const { score, usage } = await scoreContent({
    client,
    model,
    title: file,
    content,
    systemPrompt: DEFAULT_PROMPT,
  });

  console.log(score);
  console.log(`${formatUsage(usage)} cost=${formatCost(estimateCost(model, usage))}`);
  console.log(`score is a ${typeof score}, safe to compare: ${score > 80}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
