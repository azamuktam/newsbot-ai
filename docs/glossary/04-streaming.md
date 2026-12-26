# Lesson 1.4 — Streaming

## streaming

Receiving the response incrementally as an event stream instead of waiting for the complete message.

**Why it matters:** it improves perceived latency; it does not reduce tokens or cost.

## SSE (server-sent events)

The wire format: `event:` + `data:` lines. SDK helpers consume it for you.

**Why it matters:** knowing the raw form explains timeouts, reconnects and partial blocks.

## event sequence

`message_start` → `content_block_start` → `content_block_delta`* → `content_block_stop` → `message_delta` → `message_stop`.

**Why it matters:** tool arguments and text arrive in different deltas; the message is only complete at the end.

## `text_delta`

An incremental piece of plain text.

**Why it matters:** this is what a chat UI prints token by token.

## `input_json_delta`

Tool arguments arriving as **partial JSON strings**.

**Why it matters:** parsing fragments fails. Never act on them; wait for the assembled block.

## assembled message / `finalMessage()`

The completed `Message` after the stream ends.

**Why it matters:** all control flow (`stop_reason`, `tool_use`, `usage`) must be evaluated on the assembled message, not on deltas.

## stream error mid-block

A stream that dies after some blocks leaves a partially built message.

**Why it matters:** it needs the same error handling as a normal failed call, plus a decision on what to show the user.

## progress vs token streaming

Showing "searching articles…" per tool step, versus showing words appearing.

**Why it matters:** for Telegram, progress is the useful part; token streaming is churn under edit limits.
