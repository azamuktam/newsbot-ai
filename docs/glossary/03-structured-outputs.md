# Lesson 1.3 — Structured outputs

## structured output

Forcing model output into a fixed, machine-readable shape.

**Why it matters:** code needs data, models write text; the gap is where bugs live.

## the three levels

1. Ask for JSON in the prompt — unreliable.
2. JSON mode — valid JSON, but not your shape.
3. Force a schema — the exact shape you defined.

**Why it matters:** each level buys reliability at a cost (provider support, latency, rigidity).

## forced tool

Define a tool whose `input_schema` is your desired output, then force it with `tool_choice: { type: "tool", name }`. The tool is never run — its input *is* the answer.

**Why it matters:** it is how you get schema-shaped output on providers without native structured output (DeepSeek's Anthropic-compatible endpoint, for example).

## `tool_choice` modes

- `auto` — model decides (may answer in text).
- `any` — must call some tool (DeepSeek downgrades it to `auto`).
- `{type:"tool", name}` — must call this exact tool.
- `none` — no tools.

**Why it matters:** forcing guarantees *which* tool, not that the arguments are valid.

## constrained decoding

Decoding restricted so output follows a grammar or schema. Guarantees **syntax**, not **semantics**.

**Why it matters:** valid JSON can still say `score: 900` or an empty headline. Validation stays necessary.

## zod

A TypeScript validation library. `safeParse` returns success/failure without throwing; `z.infer` derives the static type from the schema.

**Why it matters:** one source of truth for runtime checks and compile-time types.

## retry-on-invalid

When validation fails, send the exact error back as a `tool_result` and retry once. If it fails again, stop with a clean error.

**Why it matters:** a retry with the error in context fixes most schema mistakes; infinite retries hide a broken prompt.

## degradation modes

The ways structured output fails: truncation, prose instead of a tool call, missing or wrong fields, values out of range.

**Why it matters:** each has a different fix (raise `max_tokens`, force the tool, tighten the schema).

## soft limit vs hard limit

A prompt asks ("keep it under 300 characters"); a schema enforces (`max(600)`).

**Why it matters:** the model optimizes for the description; the schema is the only guarantee. State the same number in both.

## truncation guard

Checking `stop_reason === "max_tokens"` before parsing.

**Why it matters:** truncated JSON parses as "invalid", masking the real cause (output too small).
