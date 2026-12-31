import type Anthropic from "@anthropic-ai/sdk"
import { createDeepSeekClient } from "../ai/client.js"
import { remainingMs, withDeadline } from "../utils/deadline.js"
import { withRetry } from "../utils/retry.js"
import { addUsage, EMPTY_USAGE, estimateCost, formatCost, formatUsage, type Usage } from "../ai/cost.js"
import { Trace } from "../utils/trace.js"
import { promptHash, toolsHash } from "../version.js"
import { loadAdminConfig } from "./config.js"
import { adminTools, isToolName, runTool, type ToolContext } from "./tools.js"
import { RepeatGuard, budgetStopReason, MAX_STEPS, REPLY_RESERVE_MS, TOTAL_BUDGET_MS } from "./limits.js"
import { formatMemoryPrompt, getMemories } from "./memory.js"
import { DeadlineError } from "../utils/deadline.js"
import { serializeToolResult } from "./result.js"

export const SYSTEM_PROMPT = `You are a read-only admin assistant for a Telegram news channel.
You can inspect articles and channel state. You cannot modify anything.
Use the tools when you need data. Do not guess article contents.
For cost, latency, "what is taking much", "what is slow", or spend/error questions use usage_report.
For "find the article about X" or "what did we post about X" use semantic_search first (hybrid keyword + meaning search with filters). Fall back to search_articles only if semantic_search is unavailable or returns nothing for an exact string. If a search returns nothing, retry once with a shorter keyword or fewer filters before saying it was not found.
For multi-part requests (compare, combine, or "both X and Y"), split them into sub-questions first, run a tool for each sub-question, and answer each part in the final reply before comparing them. Do not plan for simple one-lookup questions.
Always cite articles by the exact slug returned by a tool. Never invent or alter a slug, date, or link. When the answer is that nothing was found, do not cite any slug.
Answer in the same language the admin writes in, briefly.
Format replies for Telegram HTML: <b>, <i>, <code> only. No Markdown tables.`

export interface AgentInput {
  chatId: number
  text: string
  deadline?: number
}

export interface AgentRunResult {
  reply: string;
  steps: number;
  usage: Usage;
  seenSlugs: string[];
}

export async function runAgent(input: AgentInput): Promise<string> {
  const result = await runAgentDetailed(input);
  return result.reply;
}

export async function runAgentDetailed(input: AgentInput): Promise<AgentRunResult> {
  const trace = new Trace("admin.agent");
  // Start the budget from invocation entry (before config/secret/DB setup) and
  // keep REPLY_RESERVE_MS for the Telegram reply after the agent returns.
  const deadline = input.deadline ?? Date.now() + TOTAL_BUDGET_MS;
  try {
    return await runAgentCore(input, trace, deadline);
  } catch (err) {
    trace.emit({
      chatId: input.chatId,
      outcome: "error",
      error: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}

async function runAgentCore(input: AgentInput, trace: Trace, deadline: number): Promise<AgentRunResult> {
  const workDeadline = deadline - REPLY_RESERVE_MS
  const cfg = loadAdminConfig()
  const client = await createDeepSeekClient(cfg.deepseekApiUrl)

  const ctx: ToolContext = {
    newsTable: cfg.newsTable,
    stateTable: cfg.stateTable,
    channelId: cfg.channelId,
    deadline: workDeadline,
  }

  let systemPrompt = SYSTEM_PROMPT
  try {
    const memories = await getMemories(cfg.stateTable, String(input.chatId))
    systemPrompt += formatMemoryPrompt(memories)
  } catch (err) {
    console.warn("Failed to load admin memories:", err)
  }

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: input.text }]
  let usage = EMPTY_USAGE
  const seenSlugs = new Set<string>([...input.text.matchAll(SLUG_PATTERN)].map((m) => m[0]))
  const repeatGuard = new RepeatGuard()

  for (let step = 1; step <= MAX_STEPS; step++) {
    const stopReason = budgetStopReason(cfg.model, usage)
    if (stopReason) {
      const reply = `Stopped early: ${stopReason}. Ask me to narrow the request or try again later.`
      console.warn(`chat ${input.chatId} stopped: ${stopReason}`)
      trace.emit({ chatId: input.chatId, steps: step - 1, model: cfg.model, promptHash: promptHash(systemPrompt), toolsHash: toolsHash(adminTools), usage, costUsd: estimateCost(cfg.model, usage), outcome: "exceeded_budget", reason: stopReason })
      return { reply, steps: step - 1, usage, seenSlugs: [...seenSlugs] }
    }

    let response: Anthropic.Message
    try {
      response = await trace.span(`llm.step${step}`, () => withRetry(
        () =>
          withDeadline(remainingMs(workDeadline), (signal) =>
            client.messages.create({
              model: cfg.model,
              max_tokens: 1024,
              system: systemPrompt,
              tools: adminTools,
              tool_choice: { type: "auto" },
              thinking: { type: "disabled" },
              messages,
            }, { signal }),
          ),
        {
          retries: 2,
          onRetry: (n, err, ms) =>
            console.warn(`admin: transport retry ${n} in ${ms}ms: ${err instanceof Error ? err.message : err}`),
        },
      ))
    } catch (err) {
      const isDeadline =
        err instanceof DeadlineError ||
        (err instanceof Error && (err.name === "DeadlineError" || err.name === "AbortError"));
      if (!isDeadline) throw err
      const reply = "Stopped early: the time budget (26s) was reached. Try a simpler or more specific question."
      console.warn(`chat ${input.chatId} stopped: time budget reached at step ${step}`)
      trace.emit({ chatId: input.chatId, steps: step - 1, model: cfg.model, promptHash: promptHash(systemPrompt), toolsHash: toolsHash(adminTools), usage, costUsd: estimateCost(cfg.model, usage), outcome: "deadline" })
      return { reply, steps: step - 1, usage, seenSlugs: [...seenSlugs] }
    }

    usage = addUsage(usage, response.usage)

    if (response.stop_reason === "max_tokens") {
      throw new Error(`admin agent reply was cut off (max_tokens) at step ${step}`)
    }

    messages.push({ role: "assistant", content: response.content })

    const toolCalls = response.content.filter(
      (block): block is Anthropic.ToolUseBlock => block.type === "tool_use",
    )

    if (toolCalls.length === 0) {
      const text = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim()
      const reply = text || "No answer.";
      loggedReplyCitations(reply, seenSlugs)
      console.log(
        `chat ${input.chatId} done in ${step} step(s): ${formatUsage(usage)} cost=${formatCost(estimateCost(cfg.model, usage))}`,
      )
      trace.emit({ chatId: input.chatId, steps: step, model: cfg.model, promptHash: promptHash(systemPrompt), toolsHash: toolsHash(adminTools), usage, costUsd: estimateCost(cfg.model, usage), replyChars: reply.length });
      return { reply, steps: step, usage, seenSlugs: [...seenSlugs] };
    }

    const results: Anthropic.ToolResultBlockParam[] = []
    for (const call of toolCalls) {
      if (repeatGuard.isRepeat(call.name, call.input)) {
        const reply = `Stopped early: I repeated the same ${call.name} call without progress. Try a more specific question or different filters.`
        console.warn(`chat ${input.chatId} stopped: repeated tool call ${call.name}`)
        trace.emit({ chatId: input.chatId, steps: step, model: cfg.model, promptHash: promptHash(systemPrompt), toolsHash: toolsHash(adminTools), usage, costUsd: estimateCost(cfg.model, usage), outcome: "repeated_tool_call", tool: call.name })
        return { reply, steps: step, usage, seenSlugs: [...seenSlugs] }
      }
      let resultJson: string
      try {
        resultJson = await trace.span(`tool.${call.name}`, () =>
          withDeadline(remainingMs(workDeadline), () => executeTool(ctx, call.name, call.input)),
        )
      } catch (err) {
        if (err instanceof DeadlineError) {
          const reply = "Stopped early: the time budget (26s) was reached. Try a simpler or more specific question."
          console.warn(`chat ${input.chatId} stopped: time budget reached before tool ${call.name}`)
          trace.emit({ chatId: input.chatId, steps: step, model: cfg.model, usage, costUsd: estimateCost(cfg.model, usage), outcome: "deadline" })
          return { reply, steps: step, usage, seenSlugs: [...seenSlugs] }
        }
        resultJson = await executeTool(ctx, call.name, call.input)
      }
      for (const match of resultJson.matchAll(/"slug"\s*:\s*"([^"]+)"/g)) seenSlugs.add(match[1])
      results.push({
        type: "tool_result",
        tool_use_id: call.id,
        content: resultJson,
      })
    }
    messages.push({ role: "user", content: results })
    if (step >= 3) maskOldToolResults(messages, 2)
    if (Date.now() >= workDeadline) {
      const reply = "Stopped early: the time budget (26s) was reached. Try a simpler or more specific question."
      console.warn(`chat ${input.chatId} stopped: time budget reached after tools at step ${step}`)
      trace.emit({ chatId: input.chatId, steps: step, model: cfg.model, usage, costUsd: estimateCost(cfg.model, usage), outcome: "deadline" })
      return { reply, steps: step, usage, seenSlugs: [...seenSlugs] }
    }
    console.log(
      `chat ${input.chatId} step ${step}: ${toolCalls.map((c) => c.name).join(", ")} | in ${response.usage.input_tokens} out ${response.usage.output_tokens}`,
    )
  }

  console.log(
    `chat ${input.chatId} exceeded steps: ${formatUsage(usage)} cost=${formatCost(estimateCost(cfg.model, usage))}`,
  )
  trace.emit({ chatId: input.chatId, steps: MAX_STEPS, usage, costUsd: estimateCost(cfg.model, usage), outcome: "exceeded_steps" });
  return {
    reply: `Stopped early: I reached the ${MAX_STEPS}-step limit without finishing. Try a narrower question.`,
    steps: MAX_STEPS,
    usage,
    seenSlugs: [...seenSlugs],
  };
}

async function executeTool(ctx: ToolContext, name: string, input: unknown): Promise<string> {
  if (!isToolName(name)) {
    return `Error: unknown tool "${name}". Available tools: ${adminTools.map((t) => t.name).join(", ")}`
  }

  try {
    const result = await runTool(ctx, name, input)
    return serializeToolResult(result)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return `Error: ${message}`
  }
}

function maskOldToolResults(messages: Anthropic.MessageParam[], keepLast = 2): void {
  const groups: Anthropic.ToolResultBlockParam[][] = []

  for (const message of messages) {
    if (message.role !== "user" || typeof message.content === "string") continue
    const blocks = message.content.filter(
      (b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result",
    )
    if (blocks.length > 0) groups.push(blocks)
  }

  for (const blocks of groups.slice(0, Math.max(0, groups.length - keepLast))) {
    for (const block of blocks) {
      const size = typeof block.content === "string" ? block.content.length : 0
      if (size <= 120) continue
      block.content = `[older tool result omitted: ${size} chars]`
    }
  }
}
const SLUG_PATTERN = /\b[0-9a-f]{12}\b/g;

function loggedReplyCitations(reply: string, seenSlugs: Set<string>): void {
  const cited = [...reply.matchAll(SLUG_PATTERN)].map((m) => m[0]);
  const unknown = [...new Set(cited.filter((slug) => !seenSlugs.has(slug)))];
  if (unknown.length > 0) {
    console.warn(`citation check: reply cites slugs not returned by any tool: ${unknown.join(", ")}`);
  }
}
