import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { parseEmbedding } from "../dedup/dedup.js";
import { createPool, ensureSchema, upsertVectors, type VectorRow } from "../rag/pgvector.js";

const LIMIT = Number(process.env.LOAD_LIMIT ?? "2000");

async function main() {
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.AWS_REGION ?? "us-east-1" }));
  const rows: VectorRow[] = [];
  let startKey: Record<string, unknown> | undefined;

  do {
    const out = await ddb.send(
      new QueryCommand({
        TableName: "NewsbotData",
        IndexName: "PostedPublishedAtIndex",
        KeyConditionExpression: "posted = :p",
        FilterExpression: "#s = :st AND attribute_exists(embedding) AND attribute_exists(headline)",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":p": "posted", ":st": "confirmed" },
        ScanIndexForward: false,
        Limit: 200,
        ExclusiveStartKey: startKey,
      }),
    );

    for (const item of out.Items ?? []) {
      const embedding = typeof item.embedding === "string" ? parseEmbedding(item.embedding) : null;
      if (!embedding || embedding.length !== 1536) continue;
      rows.push({
        slug: item.slug,
        category: item.category,
        status: item.status ?? null,
        publishedAt: item.publishedAt,
        title: item.headline ?? item.title,
        description: item.description ?? null,
        link: item.link,
        embedding,
      });
      if (rows.length >= LIMIT) break;
    }

    startKey = out.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey && rows.length < LIMIT);

  const pool = createPool();
  await ensureSchema(pool);
  const inserted = await upsertVectors(pool, rows);
  console.log(`loaded ${inserted} vectors into pgvector`);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
