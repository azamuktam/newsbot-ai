import { GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { rfc3339 } from "../utils/time.js";
import { ddb } from "./client.js";
import type { ChannelState } from "../types.js";

export async function getChannel(tableName: string, channelID: string): Promise<ChannelState> {
  const out = await ddb.send(new GetCommand({ TableName: tableName, Key: { id: channelID } }));
  if (!out.Item) throw new Error(`channel not found: ${channelID}`);
  return out.Item as ChannelState;
}

export async function findChannelState(tableName: string, channelID: string): Promise<ChannelState | null> {
  const out = await ddb.send(new GetCommand({ TableName: tableName, Key: { id: channelID } }));
  return (out.Item as ChannelState | undefined) ?? null;
}

// Kept for compatibility with older callers; scheduled posts now record the
// bypass atomically in reservePostingSlot().
export async function recordCooldownBypass(tableName: string, channelId: string, at = new Date()): Promise<void> {
  await ddb.send(
    new UpdateCommand({
      TableName: tableName,
      Key: { id: channelId },
      UpdateExpression: "SET lastCooldownBypassAt = :t",
      ExpressionAttributeValues: { ":t": rfc3339(at) },
    }),
  );
}
