# Lesson 1.6 — Errors, timeouts and rate limits

## retry

Repeating a failed call a bounded number of times (here: 2 retries = 3 attempts).

**Why it matters:** transient failures (429, 5xx, network) are normal in production.

## retryable vs terminal error

Retry: 429, 5xx, connection errors, connection timeouts. Do not retry: 400 (same bad request), validation errors, user aborts, `max_tokens` truncation.

**Why it matters:** retrying a terminal error wastes budget and delays the real failure.

## exponential backoff

Delay doubles per attempt: `baseMs * 2^attempt`, capped by `maxMs`.

**Why it matters:** gives the provider time to recover instead of hammering it.

## jitter

Multiplying the delay by a random factor (0.5–1.0).

**Why it matters:** concurrent callers otherwise retry in lockstep and re-trigger the rate limit.

## `retry-after`

A **response header** (seconds or HTTP date, sometimes `retry-after-ms`) telling you when to retry. Not a field on the error object — read `err.headers`.

**Why it matters:** it is a hint, not a promise: cap it and still jitter.

## timeout vs deadline

A **timeout** is a duration per attempt; a **deadline** is a fixed end time shared across attempts.

**Why it matters:** per-attempt timeouts multiply (3 × 25 s inside a 30 s Lambda); one deadline with `remainingMs()` avoids it.

## `AbortController` / `AbortSignal`

Cancellation plumbing: the controller fires, the signal tells the in-flight SDK call or `fetch` to stop.

**Why it matters:** without passing the signal, "timeout" only stops *waiting*, not the request; and an uncleaned timer keeps Lambda alive.

## request options

The **second** argument to `client.messages.create(body, { signal })`.

**Why it matters:** `signal` in the body is a type error and is ignored — a classic silent bug.

## `maxRetries: 0`

Disables the SDK's built-in retries so only your retry layer runs.

**Why it matters:** default SDK retries (2) stack with yours: up to 6 calls per request.

## error taxonomy (SDK)

`APIError` (status + headers), `APIConnectionError`, `APIConnectionTimeoutError`, `APIUserAbortError`.

**Why it matters:** `APIUserAbortError` is *your* abort — never retry it; connection timeout is *not* — retry it.

## idempotency

An action that can be repeated without extra effect.

**Why it matters:** retrying a scoring call is fine; retrying a Telegram post is not. Side effects need dedup keys.

## failed-article marking

Persisting the failure (`lastError`, `lastErrorAt`, `scoreAttempts`) and leaving `status = draft`.

**Why it matters:** the work is retried on the next run instead of being lost or hammered every minute.

## `Promise.allSettled` + index mapping

Settling all article promises, then mapping each rejection back to its article by position.

**Why it matters:** one bad article cannot kill the batch, and the failure is attributed to the right slug.

## concurrency limit

The maximum number of calls in flight at once (3 here).

**Why it matters:** it protects against rate limits and cold-start timeouts better than unbounded `Promise.all`.
