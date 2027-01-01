# NewsBot AI

A production Telegram news pipeline and read-only admin agent in TypeScript on AWS: fetch RSS news, score and summarize articles with LLMs, embed and deduplicate them with pgvector, post to a Telegram channel with cooldown and admin approval, and answer questions about the archive through a bounded tool-calling agent.

## What it does

- **Fetch:** BBC, Guardian and Sky News RSS → cleaned drafts in DynamoDB (slug normalization, entity decoding, size/SSRF guards, 23 h staleness cutoff, conditional writes).
- **Score:** LLM importance score 0–100 with forced tool output + zod validation; shared 26 s deadline per article; atomic draft claim.
- **Enrich & post:** bilingual summary (English/Russian) + embedding; cooldown 50 min (score > 80 bypass max once/hour); duplicate check against the last 24 h; Telegram photo/text post; explicit state machine (`enriched`, `approval`, `posted`).
- **Duplicate review:** near-duplicates (cosine ≥ 0.7) go to the admin bot with Confirm/Reject buttons; Confirm posts once (atomic claim), Reject drops.
- **Admin agent:** read-only Telegram agent with 6 tools (`semantic_search`, `search_articles`, `list_articles`, `get_article`, `get_channel_state`, `usage_report`), custom tool loop (no framework), memory commands (`/remember`, `/forget`, `/memories`), MCP stdio server exposing the same tools.
- **Recovery:** stale `posting`/`scoring` claims reset by a reconciler Lambda; stale webhook claims reclaimed; Aurora scale-to-zero resume retries.

## Architecture

```text
             ┌────────────────────────────── AWS (us-east-1) ──────────────────────────────┐
 RSS feeds   │                                                                               │
 BBC/Guardian├─► FetchFunction (25m) ──► DynamoDB NewsbotData (articles, state fields)     │
 SkyNews     │        │                         │                    │                       │
             │        │ drafts                  │ scored drafts      │ posted confirmed      │
             │        ▼                         ▼                    ▼                       │
             │   ScoreFunction (10m) ──► DeepSeek (score, 0–100)      Aurora Serverless v2  │
             │        │                                               PostgreSQL + pgvector  │
             │        ▼                                               (search + dedup index) │
             │   PosterFunction (15m) ──► summary + embedding ──► dedup 0.7 ──► Telegram     │
             │        │                                   │ duplicate           @acta_world_news
             │        │                                   ▼                     │
             │        │                            Admin bot review ──► Confirm/Reject ──► post│
             │        ▼                                                               │
             │   ReconcilerFunction (15m) — resets stale posting/scoring claims        │
             │                                                                        │
             │   AdminAgentFunction ◄── Telegram webhook (@ecopen_bot, allowlisted)   │
             │   custom tool loop + limits + memory + traces ◄──► DynamoDB / Aurora / DeepSeek / CloudWatch
             │                                                                        │
             └────────────────────────────────────────────────────────────────────────┘
                                                                                        │
MCP clients (local, stdio) ──► src/cli/mcp.ts (JSON-RPC tools/list, tools/call) ◄──────┘
```

Key components:
- `src/fetcher/` RSS fetch + save · `src/ai/` LLM clients, scoring, summaries, embeddings, judge, cost
- `src/lambdas/` Lambda handlers (fetch, score, poster, admin webhook, reconciler)
- `src/rag/` SQL adapter (local Postgres or RDS Data API), pgvector, hybrid search, rerank
- `src/admin/` agent loop, tools, webhook/callbacks, memory, limits, usage report, LangGraph comparison (`src/admin/langgraph/`)
- `src/poster/` cooldown, state machine transitions · `src/telegram/` delivery helpers
- `template.yaml` AWS SAM stack · `Makefile` deploy targets

## Measured results

| What | Result | Evidence |
| --- | --- | --- |
| Hybrid RAG vs fair keyword baseline (15 queries) | **Hit@5 0.80 → 1.00**, MRR 0.63 → 0.88 (old broken scan 0/15) | `docs/evals/stage2.md` |
| Go → TS scoring parity (30 articles) | **30/30 schema-valid**, +8.8 mean score diff on Go's model | `docs/evals/stage1.md` |
| Summary groundedness (LLM judge, 20 posts) | **16/20 grounded**, negative control caught | `docs/evals/stage3-summaries.md` |
| Duplicate check (1,228 posts) | 76 flagged (6.2%), **3.5 ms/check** | `docs/notes/2.4-dedup.md` |
| Lambda latency (7-day CloudWatch, Go → TS) | scorer **2.56 s → 1.44 s avg**; poster max **48.6 s → 25.7 s** | `docs/testing-and-evidence.md` |
| Admin agent evals | **6/6 cases**, **$0.0005–0.002 per question** | `docs/evals/stage2.md`, traces |
| Custom loop vs LangGraph.js | equal quality/latency; custom **~18% cheaper** ($0.0054 vs $0.0064) | `docs/notes/4.9-langgraph-comparison.md` |
| Unit tests | **117/117 pass** | `npm test` |

## Run locally

Requirements: Node.js 22+, Docker (for pgvector), AWS credentials with DynamoDB/SSM access.

```bash
npm install
npm run typecheck        # npx tsc --noEmit
npm test                 # vitest (117 tests, no AWS/network needed)
npm run admin "show 3 draft articles"   # local admin agent run (needs env + SSM)

docker compose up -d     # local pgvector on :5433
npm run pg:load          # load 2,000 posted articles with embeddings
npm run eval:search      # retrieval + agent evals (needs pg + AWS)
npm run eval:judge       # LLM-as-judge summary groundedness (20 articles)
npm run compare:agents -- --limit 1     # custom loop vs LangGraph smoke
npm run poster           # POSTER_DRY_RUN=1 npm run poster for a dry run
npm run report           # cost/latency report from TRACE logs
npm run migrate          # apply pgvector schema migration (RDS env or local DB)
npm run recover -- <slug> confirm-posted [messageId] | requeue  # resolve uncertain deliveries
npm run mcp              # read-only MCP server over stdio
```

## Deploy (AWS SAM)

```bash
sam validate
make deploy ADMIN_CHAT_IDS=<chat_id> ADMIN_WEBHOOK_SECRET=<secret> \
  DB_VPC_ID=<vpc-id> DB_SUBNET_IDS=<subnet-a>,<subnet-b> \
  FETCH_SCHEDULE=true SCORE_SCHEDULE=true POSTER_SCHEDULE=true
make set-webhook ADMIN_BOT_TOKEN=<token> ADMIN_WEBHOOK_SECRET=<secret>   # Telegram webhook (message + callback_query)
```

`CreateDatabase=true` by default and creates the Aurora cluster in the VPC/subnets supplied by `DB_VPC_ID` and `DB_SUBNET_IDS` (two AZs). Set `CREATE_DATABASE=false` and pass existing `RDS_CLUSTER_ARN` / `RDS_SECRET_ARN` to reuse an existing pgvector database.

Stack `newsbot-admin` creates Lambda functions (Fetch, Score, Poster, Reconciler, AdminAgent), Aurora Serverless v2 PostgreSQL + pgvector, RDS Data API access and SSM secret reads. Secrets live in SSM (`/newsbot/*`), not in the repo.

## Testing and evidence

Full proof sheet with commands, test files, eval methodology, production metrics, caveats and a claim → evidence map: [`docs/testing-and-evidence.md`](docs/testing-and-evidence.md).

## Notes and decisions

- `docs/notes/` — lesson notes (RAG, dedup, vector DB, hybrid search, rerank, access control, evals, judge, tracing, versioning, explicit state, limits, recovery, memory, planning, MCP, LangGraph comparison)
- `docs/evals/` — eval sets, reports and search test set
- `agent-builder-course.md` — curriculum progress and architecture decisions
