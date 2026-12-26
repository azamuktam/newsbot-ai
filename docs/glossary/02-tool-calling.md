# Lesson 1.2 — Tool calling and the agent loop

## tool / function calling

The model does not execute anything. When tools are provided and it needs one, it returns a `tool_use` block describing which tool to run and with what arguments.

**Why it matters:** every side effect is your code's responsibility.

## `tool_use` block

The model's request: `id`, `name`, `input` (arguments), inside an `assistant` message.

**Why it matters:** the `id` is the only way to match your result to the request.

## `tool_result`

Your reply carrying the tool output, sent in a `user` message with the matching `tool_use_id`.

**Why it matters:** the API rejects a `tool_use` with no matching result; the model cannot continue without it.

## agent loop

Call the model → run the tools it asked for → send results back → repeat until it answers without asking for a tool.

**Why it matters:** this loop *is* the agent. Everything else is control around it.

## step limit

A hard cap on loop rounds (`MAX_STEPS`).

**Why it matters:** without it, a confused model loops forever and burns budget.

## input schema

A JSON Schema describing the tool's arguments.

**Why it matters:** the model chooses arguments from this schema; vague types produce unusable values.

## tool description

Prose attached to each tool, used by the model to decide when to call it.

**Why it matters:** descriptions are prompts. Bad descriptions cause wrong tool choice, not wrong code.

## parallel tool calls

One response can contain several `tool_use` blocks. All results go back together in one `user` message.

**Why it matters:** it cuts latency and steps, but you must handle N results, not one.

## prompt injection

Instructions hidden inside data the agent reads (articles, files, web pages).

**Why it matters:** learned resistance is not protection. Rules must live in code: least privilege, approval, validation.

## least privilege

Expose only the tools/permissions a task needs.

**Why it matters:** a read-only agent that is injected can leak, but cannot post, delete or pay.

## error-as-result

Return tool failures as `tool_result` text instead of throwing, so the model can recover (retry, choose another tool).

**Why it matters:** throwing kills the run for a recoverable problem.

## truncation of tool results

Capping how many characters of a tool result are sent back.

**Why it matters:** one giant result can crowd out the conversation and blow the context budget.

## harness

All the code around the model: loop, step limit, validation, caps, allowlist, secret checks.

**Why it matters:** swapping models keeps the harness; only tuning changes. The harness is the engineering.
