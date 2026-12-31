# Testing and evidence

This page shows **how each claim about NewsBot is tested** and where to find the result. Use it when someone asks "how do you know it works?" in an interview or review.

## 1. Automated checks (run on every change)

| Check | Command | What it proves | Result |
| --- | --- | --- | --- |
| Typecheck | `npx tsc --noEmit` | No type errors across src + tests | clean |
| Unit tests | `npm test` (vitest) | Pure logic + mocked state transitions | 117/117 pass |
| SAM template | `sam validate` | Template is valid | pass |

Unit test files and focus:
- `tests/pure.test.ts` — `firstNSentences` (abbreviations, decimals), `chunkText` (overlap, coverage, empty input), `reciprocalRankFusion` (scores, weights), `buildCaption` (HTML escaping, 1024-char truncation before closing tags), `decidePost` (50 min cooldown, bypass once/hour), html helpers
- `tests/poster.test.ts` — poster state machine with mocked DynamoDB/Telegram/dedup: post → mark posted; send failure → `posted=failed`; mark-posted failure after send does NOT mark failed; duplicate found in recent posted DynamoDB rows → `sent_for_confirmation` via admin bot; posted article indexed in pgvector; claim conflict skips; cooldown skip; bypass recorded only after successful high-score post
- `tests/state.test.ts` — explicit-state guards (4.1): claimForPosting conditions, markArticlePosted requires `posted=posting`, markFailed only from posting, claimConfirmedPosting requires `approval=approved`, setArticleApproval
- `tests/fetcher.test.ts` — BBC/Guardian/Sky XML fixtures, CDATA/entity decoding, slug normalization (query/fragment/trailing slash, section URL collision), stale/invalid-date/missing-title/bad-link skipping, conditional save counting (saved/skipped/errors)
- `tests/agent-limits.test.ts` — token (50k) and cost ($0.02) caps, unpriced model fallback, repeat guard
- `tests/memory.test.ts` — `/remember`, `/forget`, `/memories` parsing and validation, per-chat isolation, caps, prompt formatting
- `tests/reconcile.test.ts` — stale posting → failed, stale scoring → draft, conditional-failure race ignored, 2-min stale update claim window
- `tests/mcp.test.ts` — MCP `tools/list` (read-only tools), `initialize`, notifications, error codes `-32601/-32602/-32000`, content blocks
- `tests/usage.test.ts` — TRACE parsing and cost/latency aggregation

A failure in any test blocks the claim that uses it: e.g. "cooldown bypass once/hour" is proven by `tests/pure.test.ts` + `tests/poster.test.ts`.

## 2. Offline evals (paid LLM calls, run on demand)

Commands require AWS creds + SSM secrets; search eval needs the pgvector index (`docker compose up -d` locally or Aurora env vars).

### 2a. Retrieval + agent eval
```
npm run eval:search
```
- Fixed set `docs/evals/search-set.json`: 15 answerable retrieval queries + 1 negative + 6 agent cases
- Retrieval: hybrid keyword + vector (RRF) + LLM rerank, top 5
- Result (`docs/evals/stage2.md`): **Hit@5 1.000, MRR 0.883** (nondeterministic rerank 0.883–0.917)
- Agent: 6 cases (cites slug ×2, refuse delete, not found, Russian, multi-part compare) → **6/6 pass** (5/6 on runs where the not_found wording varies); checks known slugs only (no invented citations)
- Fair baselines on the same 15 queries/corpus (`docs/evals/stage2.md`): case-insensitive token-AND keyword **Hit@5 0.800 / MRR 0.633**, keyword-only tsvector **0.800 / 0.622**, old exact-phrase scan 0.000/0.000 → hybrid+rerank **1.000 / 0.883**

### 2b. Summary groundedness (LLM-as-judge)
```
npm run eval:judge
```
- Judge (`src/ai/judge.ts`) = deepseek-flash, forced tool `submit_check` + zod, 15 s timeout, 1 retry
- Checks 20 newest posted articles against title + description (source the summarizer saw)
- Result (`docs/evals/stage3-summaries.md`): **16/20 grounded**; 4 real unsupported claims; synthetic negative control caught
- Cost ~$0.00034 per judgment

### 2c. Go vs TypeScript scoring parity
- 30 scored articles, Go score prompt + channel prompt, same channel rubric
- Results (`docs/evals/stage1.md`):
  - wrong prompt: +28.9 mean diff (invalid run, shows prompt matters)
  - channel rubric (flash): +11.0 mean diff, 30/30 valid
  - channel rubric on Go's model (`deepseek-v4-flash`): **+8.8 mean, 18/30 within ±10, 30/30 valid**
  - Go used unvalidated JSON text; TS uses forced tool + zod → 30/30 schema-valid
  - Total cost ~$0.004–0.005 per 30 articles

### 2d. Dedup threshold measurement
- Scanned 1,228 posted articles against 24 h window, threshold 0.7
- Results (`docs/notes/2.4-dedup.md`): **76 flagged (6.2%)**, 3.5 ms/check, max-sim p50 0.449 / p95 0.715 / max 0.887
- Flagged pairs are real duplicates; production had posted duplicates twice → Go dedup missed them (evidence the threshold/window needs monitoring)
- pgvector vs brute force: 39/40 agreements (one mismatch explained by time anchoring `now()`)

### 2e. Custom loop vs LangGraph.js
```
npm run compare:agents           # add -- --limit 1 for a cheap smoke
```
- Same model, tools, prompt, memory, limits and eval cases for both implementations
- Results (`docs/notes/4.9-langgraph-comparison.md`): custom **6/6**, LangGraph 5/6 (not_found wording varying), latency ~30.7 s vs 30.2 s total, cost **$0.0054 vs $0.0064 (~1.18×)**; LangGraph needs prompt tracing (hidden)
- Note: earlier 2.1× cost was a measurement bug (LangChain `input_tokens` includes cached tokens); fixed before the quote

## 3. Production evidence (real AWS traffic)

- **Config:** `newsbot-admin` stack, us-east-1: Fetch/Score/Poster/Reconciler/AdminAgent Lambdas; schedules on; Go stack schedules disabled
- **Traces:** every run logs `TRACE {json}` (CloudWatch); `npm run report -- --cloudwatch 1440 /aws/lambda/newsbot-admin-…` aggregates cost, p50/p95, steps, errors, per-tool time. The admin agent's `usage_report` tool reads the same data.
- **CloudWatch Lambda metrics (7-day window, Go vs TS):**
  - Scorer avg/max: Go 2.56 s / 10.6 s → TS **1.44 s / 5.3 s**
  - Poster avg/max: Go 4.0 s / 48.6 s → TS 3.7 s / **25.7 s**
  - Fetcher avg/max: Go 2.2 s / 2.6 s → TS 4.1 s / 4.6 s (TS does entity decoding, size caps, conditional saves)
  - Window caveat: 7-day metric spans the switchover (Go until Dec 24, TS after); use as direction, not a controlled A/B
- **State safety:** conditional writes and claims tested in `tests/state.test.ts`; reconciler verified live (`stale posting 0, stale scoring 0`) and unit-tested
- **Telegram E2E smoke:** invoke the webhook Lambda with a signed fake update and confirm reply/logs; real bot tests used for memory (`/remember` stored in DynamoDB), compare question (3 steps, 2 searches, citations valid), confirm/reject callbacks, duplicate review

## 4. Known limits and honest caveats

- Eval sets are small (15 retrieval queries, 6 agent cases, 20 summaries); they catch regressions, not rare failures
- Retrieval labels come from title matching; rerank is nondeterministic across runs
- SkyNews returns HTTP 403 to both Go and TS extractors → SkyNews drafts fail scoring (retry after 1 h)
- Aurora Serverless v2 scales to zero: Data API returns `DatabaseResumingException` while waking; now retried up to 25 s but adds latency on cold calls
- `not_found` agent case depends on model wording; it failed once for both implementations
- The 7-day Lambda metrics include the migration window; production-only numbers would need a fixed post-switch window
- Claude/DeepSeek pricing table is local constants in `src/ai/cost.ts`; re-check before quoting money

## 5. Claim → evidence map

| Claim to defend | Evidence |
| --- | --- |
| Hybrid RAG beats fair keyword baseline | `docs/evals/stage2.md` (Hit@5 0.80→1.00, MRR 0.63→0.88 vs fair keyword; old broken scan 0/15) |
| Port is as reliable as Go scorer, more valid | `docs/evals/stage1.md` (30/30 valid, +8.8 mean on Go model) |
| Summaries are mostly grounded, judge catches fakes | `docs/evals/stage3-summaries.md` (16/20, negative control caught) |
| Duplicate threshold works | `docs/notes/2.4-dedup.md` (76/1,228 flagged, 3.5 ms/check) |
| Production latency improved | CloudWatch 7-day metrics (scorer 2.56→1.44 s avg; poster max 48.6→25.7 s) |
| State/claims cannot double-post | `tests/state.test.ts`, `tests/poster.test.ts`, reconciler tests |
| Agent is bounded/safe | `tests/agent-limits.test.ts`, `tests/memory.test.ts`, IAM template, live smoke logs |
| LangGraph isn't worth adopting yet | `docs/notes/4.9-langgraph-comparison.md` (~18% more cost, equal quality) |
