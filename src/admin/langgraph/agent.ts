import { ChatAnthropic } from "@langchain/anthropic";
import { DynamicStructuredTool } from "@langchain/core/tools";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import type { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { getDeepSeekKey } from "../../secrets.js";
import { addUsage, EMPTY_USAGE, estimateCost, type Usage as CostUsage } from "../../ai/cost.js";
import { Trace } from "../../utils/trace.js";
import { loadAdminConfig } from "../config.js";
import { SYSTEM_PROMPT } from "../agent.js";
import { RepeatGuard, budgetStopReason, MAX_STEPS, TOTAL_BUDGET_MS } from "../limits.js";
import { formatMemoryPrompt, getMemories } from "../memory.js";
import {
  adminTools,
  getArticleInput,
  getChannelStateInput,
  isToolName,
  listArticlesInput,
  runTool,
  searchArticlesInput,
  semanticSearchInput,
  usageReportInput,
  type ToolContext,
  type ToolName,
} from "../tools.js";

const MAX_TOOL_RESULT_CHARS = 4000;
const SLUG_PATTERN = /\b[0-9a-f]{12}\b/g;

const SCHEMAS: Record<ToolName, z.ZodTypeAny> = {
  list_articles: listArticlesInput,
  semantic_search: semanticSearchInput,
  search_articles: searchArticlesInput,
  get_article: getArticleInput,
  get_channel_state: getChannelStateInput,
  usage_report: usageReportInput,
};

const AgentState = Annotation.Root({
  messages: Annotation<BaseMessage[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  steps: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  usage: Annotation<CostUsage>({
    reducer: (a: CostUsage, b: CostUsage) => addUsage(a, b),
    default: (): CostUsage => EMPTY_USAGE,
  }),
  seenSlugs: Annotation<string[]>({
    reducer: (a, b) => [...new Set([...a, ...b])],
    default: () => [],
  }),
});

export interface AgentResult {
  reply: string;
  steps: number;
  usage: CostUsage;
  seenSlugs: string[];
  costUsd: number | null;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (typeof b === "string" ? b : b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : ""))
      .join("")
      .trim();
  }
  return "";
}

async function executeTool(ctx: ToolContext, name: string, input: unknown): Promise<string> {
  if (!isToolName(name)) {
    return `Error: unknown tool "${name}". Available tools: ${adminTools.map((t) => t.name).join(", ")}`;
  }
  try {
    const result = await runTool(ctx, name, input);
    const json = JSON.stringify(result);
    return json.length > MAX_TOOL_RESULT_CHARS ? `${json.slice(0, MAX_TOOL_RESULT_CHARS)}... (truncated)` : json;
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export async function runLangGraphAgent(input: { chatId: number; text: string }): Promise<AgentResult> {
  const cfg = loadAdminConfig();
  const ctx: ToolContext = {
    newsTable: cfg.newsTable,
    stateTable: cfg.stateTable,
    channelId: cfg.channelId,
  };
  const trace = new Trace("admin.agent.langgraph");

  const apiKey = await getDeepSeekKey();
  const model = new ChatAnthropic({
    model: cfg.model,
    apiKey,
    anthropicApiUrl: cfg.deepseekApiUrl,
    maxTokens: 1024,
    temperature: 0,
  });

  const langchainTools = adminTools.map(
    (t) =>
      new DynamicStructuredTool({
        name: t.name,
        description: t.description ?? "",
        schema: SCHEMAS[t.name as ToolName],
        func: async () => "",
      }),
  );
  const modelWithTools = model.bindTools(langchainTools);

  let systemPrompt = SYSTEM_PROMPT;
  try {
    const memories = await getMemories(cfg.stateTable, String(input.chatId));
    systemPrompt += formatMemoryPrompt(memories);
  } catch (err) {
    console.warn("Failed to load admin memories:", err);
  }

  const repeatGuard = new RepeatGuard();
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const initialSlugs = [...input.text.matchAll(SLUG_PATTERN)].map((m) => m[0]);

  const graph = new StateGraph(AgentState)
    .addNode("agent", async (state) => {
      if (Date.now() >= deadline) {
        return {
          messages: [new AIMessage("Stopped early: the time budget (26s) was reached. Try a simpler or more specific question.")],
          steps: state.steps + 1,
        };
      }
      const stopReason = budgetStopReason(cfg.model, state.usage);
      if (stopReason) {
        return {
          messages: [new AIMessage(`Stopped early: ${stopReason}. Ask me to narrow the request or try again later.`)],
          steps: state.steps + 1,
        };
      }
      if (state.steps >= MAX_STEPS) {
        return {
          messages: [new AIMessage(`Stopped early: I reached the ${MAX_STEPS}-step limit without finishing. Try a narrower question.`)],
          steps: state.steps + 1,
        };
      }
      const response = (await trace.span(`llm.step${state.steps + 1}`, () =>
        modelWithTools.invoke([new SystemMessage(systemPrompt), ...state.messages]),
      )) as AIMessage;
      const meta = response.usage_metadata;
      const cacheRead = meta?.input_token_details?.cache_read ?? 0;
      const totalInput = meta?.input_tokens ?? 0;
      // LangChain's input_tokens includes cached tokens; our cost model expects
      // uncached input + cache_read_input_tokens separately.
      const stepUsage: CostUsage = {
        input_tokens: Math.max(0, totalInput - cacheRead),
        output_tokens: meta?.output_tokens ?? 0,
        cache_read_input_tokens: cacheRead,
      };
      return { messages: [response], steps: state.steps + 1, usage: stepUsage };
    })
    .addNode("tools", async (state) => {
      const last = state.messages[state.messages.length - 1] as AIMessage;
      const calls = last.tool_calls ?? [];
      const results: ToolMessage[] = [];
      const slugs: string[] = [];
      for (const call of calls) {
        if (repeatGuard.isRepeat(call.name, call.args)) {
          results.push(
            new ToolMessage({
              content: `Stopped: repeated the same ${call.name} call without progress.`,
              tool_call_id: call.id ?? call.name,
              name: call.name,
            }),
          );
        } else {
          const resultJson = await trace.span(`tool.${call.name}`, () => executeTool(ctx, call.name, call.args));
          for (const m of resultJson.matchAll(/"slug"\s*:\s*"([^"]+)"/g)) slugs.push(m[1]);
          results.push(
            new ToolMessage({
              content: resultJson,
              tool_call_id: call.id ?? call.name,
              name: call.name,
            }),
          );
        }
      }
      return { messages: results, seenSlugs: slugs };
    })
    .addEdge(START, "agent")
    .addConditionalEdges("agent", (state) => {
      const last = state.messages[state.messages.length - 1] as AIMessage;
      const hasTools = Boolean(last?.tool_calls && last.tool_calls.length > 0);
      return hasTools ? "tools" : END;
    })
    .addEdge("tools", "agent")
    .compile();

  const finalState = await graph.invoke(
    { messages: [new HumanMessage(input.text)], steps: 0, seenSlugs: initialSlugs },
    { recursionLimit: 30, configurable: { thread_id: `lg:${input.chatId}:${Date.now()}` } },
  );

  const messages = finalState.messages as BaseMessage[];
  let lastAi: AIMessage | null = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] instanceof AIMessage || (messages[i] as { _getType?: () => string })._getType?.() === "ai") {
      lastAi = messages[i] as AIMessage;
      break;
    }
  }
  const seenSlugs = [...new Set(finalState.seenSlugs ?? [])];
  const reply = lastAi ? contentToText(lastAi.content) : "No answer.";
  const usage = finalState.usage ?? EMPTY_USAGE;
  const costUsd = estimateCost(cfg.model, usage);
  trace.emit({
    chatId: input.chatId,
    steps: finalState.steps,
    model: cfg.model,
    usage,
    costUsd,
    replyChars: reply.length,
  });
  return { reply, steps: finalState.steps, usage, seenSlugs, costUsd };
}
