import { getChannel } from "../db/state.js";

export const POST_COOLDOWN_MS = 50 * 60 * 1000;
export const BYPASS_WINDOW_MS = 60 * 60 * 1000;
export const BYPASS_MIN_SCORE = 80;
export const MAX_BYPASSES_PER_HOUR = 1;

export interface CooldownDecision {
  skip: boolean;
  bypassed: boolean;
  reason: string;
}

export async function decidePost(
  stateTable: string,
  channelId: string,
  score: number,
  now: Date = new Date(),
): Promise<CooldownDecision> {
  const state = await getChannel(stateTable, channelId);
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
