import { confirmUncertainPosted, requeueUncertainArticle } from "../db/workflow.js";

const [slug, action, messageId] = process.argv.slice(2);
const tableName = process.env.NEWS_TABLE ?? "NewsbotData";

if (!slug || (action !== "confirm-posted" && action !== "requeue")) {
  console.error("Usage: npm run recover -- <slug> confirm-posted [messageId] | requeue");
  process.exit(2);
}

if (action === "confirm-posted") {
  await confirmUncertainPosted(tableName, slug, messageId ? Number(messageId) : undefined);
  console.log(`Marked ${slug} posted (confirmed after checking the channel).`);
} else {
  console.log(`Requeueing ${slug} only if no Telegram messageId was recorded...`);
  await requeueUncertainArticle(tableName, slug);
  console.log(`Requeued ${slug} as scored draft.`);
}
