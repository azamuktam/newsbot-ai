# Lesson 1.1 — The API call

## stateless model

The model keeps **no memory** between requests. Every call must resend the system prompt and the full message list; the "conversation" exists only because your code replays it.

**Why it matters:** token cost grows every turn, and anything you forget to resend does not exist for the model.

## token

The unit of text the model reads and writes. Roughly ¾ of an English word. You pay per input token and per output token.

**Why it matters:** cost, latency and the context window are all measured in tokens, not characters.

## context window

The maximum number of tokens one request can contain (input + output).

**Why it matters:** long tool results and long histories hit this limit before they hit your bank account.

## system prompt

Instructions passed separately from the conversation, in the `system` parameter.

**Why it matters:** it is not in `messages`, so it is resent on every call and is the best place for stable rules (it also caches well).

## message roles

`user` and `assistant` turns, replayed in order. Tool results are sent as `user` messages.

**Why it matters:** wrong roles produce confusing behaviour or API errors; the model treats each role differently.

## max_tokens

Hard cap on output length for one call.

**Why it matters:** it is a safety valve, not a target. Hitting it silently truncates the answer.

## stop_reason

Why generation ended: normal end, `tool_use`, `max_tokens`, etc.

**Why it matters:** production code must check it. `max_tokens` means "the answer is incomplete, do not parse it".

## content blocks

A response's `content` is an array of typed blocks (`text`, `tool_use`, `thinking`), not a plain string.

**Why it matters:** you filter by `block.type`; treating it as a string loses tool calls.

## usage

Token counts returned with each response: input, output, and cached-token fields.

**Why it matters:** the basis for cost logging and for spotting loops or oversized tool results.

## prompt caching

A stable prefix (system + tools) can be cached by the provider and billed cheaper on later calls. Cached tokens appear as `cache_read_input_tokens`, sometimes excluded from `input_tokens`.

**Why it matters:** you cannot compare `input_tokens` across providers without knowing whether caching is included.
