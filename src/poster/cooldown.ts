import { randomUUID } from "node:crypto";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { ddb } from "../db/client.js";
import { getChannel } from "../db/state.js";
import { rfc3339 } from "../utils/time.js";
import type { ChannelState } from "../types.js";

export const POST_COOLDOWN_MS = 50 * 60 * 1000;
export const BYPASS_WINDOW_MS = 60 * 60 * 1000;
export const BYPASS_MIN_SCORE = 80;
export const MAX_BYPASSES_PER_HOUR = 1;
export const SLOT_LEASE_MS = 3 * 60 * 1000;

export interface CooldownDecision {
  skip: boolean;
  bypassed: boolean;
  reason: string;
}

export function evaluateCooldown(state: ChannelState, score: number, now: Date = new Date()): CooldownDecision {
  const nowMs = now.getTime();
  const sinceLastPost = state.lastPostedAt ? nowMs - new Date(state.lastPostedAt).getTime() : Infinity;
  const sinceLastBypass = state.lastCooldownBypassAt
    ? nowMs - new Date(state.lastCooldownBypassAt).getTime()
    : Infinity;

  if (sinceLastPost >= POST_COOLDOWN_MS) {
    return { skip: false, bypassed: false, reason: "cooldown elapsed" };
  }

  if (score <= BYPASS_MIN_SCORE) {
    return { skip: true, bypassed: false, reason: `within cooldown and score ${score} <= ${BYPASS_MIN_SCORE}` };
  }

  if (sinceLastBypass < BYPASS_WINDOW_MS) {
    return {
      skip: true,
      bypassed: false,
      reason: `score ${score} > ${BYPASS_MIN_SCORE} but a cooldown bypass was already used within the last hour`,
    };
  }

  return { skip: false, bypassed: true, reason: `score ${score} > ${BYPASS_MIN_SCORE}; cooldown bypass available` };
}

export async function decidePost(
  stateTable: string,
  channelId: string,
  score: number,
  now: Date = new Date(),
): Promise<CooldownDecision> {
  const state = await getChannel(stateTable, channelId);
  return evaluateCooldown(state, score, now);
}

export interface SlotReservation {
  acquired: boolean;
  owner: string;
  bypassed: boolean;
  reason: string;
}

/**
 * Atomically reserve the single posting slot for a channel.
 *
 * The condition re-checks the cooldown and hourly bypass window in the same
 * UpdateItem that writes slotOwner/slotUntil, so two concurrent invocations
 * cannot both use the same cooldown bypass. A bypass is consumed at
 * reservation time, before delivery.
 */
export async function reservePostingSlot(
  stateTable: string,
  channelId: string,
  options: { score: number; now?: Date; manual?: boolean; owner?: string },
): Promise<SlotReservation> {
  const now = options.now ?? new Date();
  const owner = options.owner ?? randomUUID();
  const state = await getChannel(stateTable, channelId);
  const decision = options.manual
    ? { skip: false, bypassed: false, reason: "manual approval" }
    : evaluateCooldown(state, options.score, now);

  if (decision.skip) {
    return { acquired: false, owner, bypassed: false, reason: decision.reason };
  }

  const nowStr = rfc3339(now);
  const cooldownCutoff = rfc3339(new Date(now.getTime() - POST_COOLDOWN_MS));
  const bypassCutoff = rfc3339(new Date(now.getTime() - BYPASS_WINDOW_MS));
  const slotUntil = rfc3339(new Date(now.getTime() + SLOT_LEASE_MS));
  const slotFree = "(attribute_not_exists(slotUntil) OR slotUntil <= :now)";

  let condition: string;
  const values: Record<string, unknown> = {
    ":owner": owner,
    ":slotUntil": slotUntil,
    ":now": nowStr,
    ":cooldownCutoff": cooldownCutoff,
    ":slotBypassed": false,
  };
  let update = "SET slotOwner = :owner, slotUntil = :slotUntil, slotBypassed = :slotBypassed";

  if (options.manual) {
    condition = slotFree;
  } else if (decision.bypassed) {
    condition =
      `${slotFree} AND lastPostedAt > :cooldownCutoff AND ` +
      "(attribute_not_exists(lastCooldownBypassAt) OR lastCooldownBypassAt <= :bypassCutoff)";
    values[":bypassCutoff"] = bypassCutoff;
    values[":slotBypassed"] = true;
    update =
      "SET slotOwner = :owner, slotUntil = :slotUntil, slotBypassed = :slotBypassed, lastCooldownBypassAt = :now";
  } else {
    condition = `${slotFree} AND (attribute_not_exists(lastPostedAt) OR lastPostedAt <= :cooldownCutoff)`;
  }

  try {
    await ddb.send(
      new UpdateCommand({
        TableName: stateTable,
        Key: { id: channelId },
        UpdateExpression: update,
        ConditionExpression: condition,
        ExpressionAttributeValues: values,
      }),
    );
    return { acquired: true, owner, bypassed: decision.bypassed, reason: decision.reason };
  } catch (err) {
    if (err instanceof Error && err.name === "ConditionalCheckFailedException") {
      return {
        acquired: false,
        owner,
        bypassed: false,
        reason: "posting slot unavailable or cooldown state changed",
      };
    }
    throw err;
  }
}

export async function completePostingSlot(
  stateTable: string,
  channelId: string,
  owner: string,
  at: Date = new Date(),
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: stateTable,
        Key: { id: channelId },
        UpdateExpression: "SET lastPostedAt = :t REMOVE slotOwner, slotUntil, slotBypassed",
        ConditionExpression: "slotOwner = :owner",
        ExpressionAttributeValues: { ":t": rfc3339(at), ":owner": owner },
      }),
    );
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

export async function releasePostingSlot(
  stateTable: string,
  channelId: string,
  owner: string,
): Promise<boolean> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: stateTable,
        Key: { id: channelId },
        UpdateExpression: "REMOVE slotOwner, slotUntil, slotBypassed",
        ConditionExpression: "slotOwner = :owner",
        ExpressionAttributeValues: { ":owner": owner },
      }),
    );
    return true;
  } catch (err) {
    if (err instanceof Error && err.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}
