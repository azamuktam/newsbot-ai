# CS329Z Lecture 4 — Tool Use & MCP (study notes)

Source: `~/Documents/cs329z-lectures/L04-tool-use-mcp.html` (Stanford CS329Z, Diyi Yang).

## One idea
Model writes a tool call (name + JSON args) -> your code validates & runs it -> result goes back -> model continues. The model never runs anything itself.

## Why tools (3 gaps)
- Can't compute exactly (math, logic, verifiers)
- Never saw it (cutoff, private data, long tail) -> search/RAG/APIs
- Can't reach (live state, databases, world) -> function calling/MCP/browsers

## Learning tool use (research lineage)
- **Toolformer**: sample API calls in text, execute, keep only calls whose result lowers next-token loss, fine-tune. Lesson: a call is useful only if result helps.
- **ToolkenGPT**: each tool = a learned token (toolken) + embedding; cheap to add tools.
- **ToolLLM / ToolLLaMA**: 16k+ RapidAPI tools; needs an **API retriever** (tool selection becomes retrieval).
- **Gorilla**: retrieval-aware training on 1.6k API docs; **AST sub-tree matching** to measure hallucinated calls. Check call structure with code.

## Standard interfaces
- **REST** (for humans) -> **function calling** (JSON schema per tool; model outputs name+args; harness runs) -> **MCP** (one protocol for ecosystem; discover at runtime).
- **MCP**: host (AI app) / client (one per connection) / server. Exposes **tools** (actions), **resources** (read data), **prompts** (templates). JSON-RPC: `tools/list`, `tools/call`. `OpenAPI -> MCP` via FastMCP. **Inbound auth** (who may call server, token per client) vs **outbound auth** (server's API keys; agent never sees them).

## Evaluating tool use
- **BFCL**: single calls — multiple functions, parallel calls, relevance detection ("no tool needed"); check via AST match, execution, state checks.
- **ToolBench**: real API chains.
- **τ-bench**: tool + agent + simulated user + policy; grade final DB state; **pass^k** for consistency.
- Failure modes: selection, arguments, hallucinated tool; sequencing, recovery; policy, interaction, non-determinism.

## Skills for our code
- Loop: **never run an unchecked call**; return clear errors as text with call ID; parallel independent calls; limits (steps/time/cost).
- Tools: verb+object names; description says when to use and when not; tight types/enums; small capped results; helpful errors; few tools; read vs write separated.
- MCP server for Lesson 4.8: start read-only tools (`search_articles`, `get_article`, `get_channel_state`), reuse existing schemas as `inputSchema`, stdio local / HTTP remote, inbound/outbound auth, write tools last with approval, test from a real host.
- Test set: right tool, right args, parallel, relevance(no tool), missing ability, recovery, ask-don't-assume, consistency (pass^k).

## How this maps to NewsBot today
- Loop = hand-written in `src/admin/agent.ts` (validated tool inputs via zod, errors returned to model, caps, masking, 8 steps, 26s budget).
- Tools = 5 read tools (`semantic_search`, `search_articles`, `list_articles`, `get_article`, `get_channel_state`), descriptions with "when to use/when not", result caps.
- Hallucinated calls already mitigated: zod parse + unknown tool error; citations only from known slugs (`seenSlugs` + `loggedReplyCitations`).
- Gaps to close in 4.8: MCP server exposing the read tools (tools/list + tools/call), AST-like structural check of tool args in evals, consistency pass^k, relevance/no-tool cases in eval set.
