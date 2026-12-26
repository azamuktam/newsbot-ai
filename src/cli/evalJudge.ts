import { writeFile } from "node:fs/promises";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { createDeepSeekClient } from "../ai/client.js";
import { estimateCost, formatCost } from "../ai/cost.js";
import { judgeSummary } from "../ai/judge.js";

const LIMIT = Number(process.env.JUDGE_LIMIT ?? "20");

async function main() {
  const ddb = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: process.env.AWS_REGION ?? "us-east-1" }),
  );
  const client = await createDeepSeekClient(
    process.env.DEEPSEEK_API_URL ?? "https://api.deepseek.com/anthropic",
  );
  const model = process.env.DEEPSEEK_MODEL ?? "deepseek-flash";

  const out = await ddb.send(
    new QueryCommand({
      TableName: "NewsbotData",
      IndexName: "PostedPublishedAtIndex",
      KeyConditionExpression: "posted = :p",
      FilterExpression: "#s = :st AND attribute_exists(headline) AND attribute_exists(summary)",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":p": "posted", ":st": "confirmed" },
      ScanIndexForward: false,
      Limit: 200,
    }),
  );
  const articles = (out.Items ?? []).filter((a) => a.headline && a.summary && a.description).slice(0, LIMIT);

  const rows: string[] = [];
  let grounded = 0;
  let totalCost = 0;

  for (const a of articles) {
    const res = await judgeSummary({
      client,
      model,
      sourceTitle: a.title,
      sourceText: String(a.description).slice(0, 4000),
      headline: a.headline,
      summary: a.summary,
    });
    const cost = estimateCost(model, {
      input_tokens: res.usage.input_tokens,
      output_tokens: res.usage.output_tokens,
      cache_read_input_tokens: 0,
    }) ?? 0;
    totalCost += cost;
    if (res.grounded) grounded++;
    rows.push(
      `| ${a.slug} | ${res.grounded ? "grounded" : "NOT grounded"} | ${res.problems.join("; ").slice(0, 200) || "-"} | ${formatCost(cost)} |`,
    );
    console.log(`${res.grounded ? "OK " : "BAD"} ${a.slug} ${res.grounded ? "" : res.problems.join("; ").slice(0, 160)}`);
  }

  // Synthetic negative control: inject a false claim so the judge must catch it
  const control = await judgeSummary({
    client,
    model,
    sourceTitle: "Control fixture",
    sourceText: "The central bank kept interest rates unchanged at 4.5% on Thursday.",
    headline: "Central bank raises interest rates to 6%",
    summary: "The central bank increased rates by 150 basis points, officials said, surprising markets.",
  });
  const controlCaught = !control.grounded;

  const body = `# Stage 3.2 — LLM-as-judge on summaries

Date: ${new Date().toISOString().slice(0, 10)}
Judge: ${model}, forced tool \`submit_check\` + zod, source = title + description (what the summarizer saw), ${articles.length} posted articles.

| Slug | Verdict | Problems | Cost |
|---|---|---|---|
${rows.join("\n")}

- **Grounded: ${grounded}/${articles.length}**
- Judge cost: ${formatCost(totalCost)} total (~${formatCost(totalCost / Math.max(1, articles.length))} per article)
- **Negative control** (source says rates unchanged at 4.5%, generated headline says raised to 6%): judge verdict = ${controlCaught ? "correctly NOT grounded" : "MISSED - false positive"}; problems: ${control.problems.join("; ").slice(0, 200) || "-"}
`;
  await writeFile("docs/evals/stage3-summaries.md", body);
  console.log(`\nGrounded ${grounded}/${articles.length} | control ${controlCaught ? "caught" : "MISSED"} | cost ${formatCost(totalCost)} | wrote docs/evals/stage3-summaries.md`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
