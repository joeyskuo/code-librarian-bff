# code-librarian-bff

BFF that drives an agentic loop for a RAG pipeline: code embeddings, vector search, reranking, and response streaming via SSE. Integrates a job queue with in-flight deduplication, enforces proof-of-work authentication, weekly budget caps, and repository and file size limits. Connects to the Anthropic API and a custom FastAPI tool server.

## Stack

- **Runtime**: Node.js, TypeScript, Express 5
- **AI**: Anthropic SDK (claude-sonnet-4-6 for responses, claude-haiku-4-5 for reranking and annotations)
- **Queue**: BullMQ backed by Redis
- **Cache / State**: ioredis
- **Observability**: OpenTelemetry + Langfuse, Pino structured logging
- **Auth**: SHA-256 proof-of-work challenge/response

## How it works

```
POST /agent/stream
      |
      v
BullMQ job queue
      |
      v
Agent loop (claude-sonnet-4-6)
  1. prepare_search   -- enriches query, returns file tree + embedding count
  2. embed_repository -- indexes repo if not yet embedded (optional)
  3. run_queries      -- runs up to 3 sub-queries in parallel
                        server reranks results with Haiku before returning
                        context to Claude
      |
      v
Claude streams final answer
      |
      v
Haiku generates annotations (parallel with streaming)
      |
      v
SSE events flushed to client
```

Each agent turn is a standard Anthropic tool-use loop. After `run_queries` returns, the server sets `tool_choice: none` so Claude responds directly from the ranked context without calling further tools.

## SSE event types

| type | payload | description |
|---|---|---|
| `delta` | `text` | streaming text chunk |
| `status` | `text` | progress message (Searching, Reranking, etc.) |
| `sources_pending` | `originalPrompt` | reranking started, skeleton state |
| `sources` | `originalPrompt, query, results` | ranked + annotated source files |
| `done` | `conversationId` | stream complete |
| `error` | `text` | terminal error |

## Reranking pipeline

`run_queries` returns raw similarity matches from the code-librarian API. Before injecting context into Claude, the server runs two Haiku calls:

1. **Selection** -- Haiku picks the top 5 most relevant results from the full deduped set via forced tool use (`select_results`).
2. **Annotations** -- Haiku generates per-file relevance summaries and highlighted line ranges (`submit_metadata`). Runs concurrently with Claude's streaming response so it does not add to latency.

## Proof-of-work

Every request to `POST /agent/stream` must include a valid PoW solution:

```
GET /challenge                        -> { challenge, difficulty }
SHA-256(challenge + nonce)[0..16 bits] must be zero
POST /agent/stream
  x-pow-challenge: <challenge>
  x-pow-nonce:     <nonce>
```

Challenges are stored in Redis with a 5-minute TTL and consumed atomically on first use to prevent replay attacks.

## Budget

Weekly spend cap tracked in Redis, reset every Monday midnight UTC.

| buckets |
|---|
| Weekly inference |
| Weekly embedding |
| Per-conversation |

## Duplicate request handling

`POST /agent/stream` deduplicates by `hash(conversationId + prompt)`. If the same job is already in-flight, the new connection subscribes to the existing EventEmitter and receives all remaining events without queueing a second job.

## Source layout

```
src/
  server.ts                   -- Express entry point, env validation
  bootstrap.ts                -- Redis ping, queue drain on startup
  routes/
    agent.ts                  -- POST /agent/stream, PoW check, SSE setup
    challenge.ts              -- GET /challenge
  agent/
    agent.ts                  -- AgentJobData, StreamCallbacks, AgentJobState interfaces
    loop.ts                   -- budget checks, state init, turn loop
    turn.ts                   -- single Anthropic request + dispatch
    handlers.ts               -- end_turn and tool_use handlers
    response.ts               -- stream event handling, annotation Promise.all, usage logging
    rerank.ts                 -- rerankWithHaiku, generateAnnotations
    worker.ts                 -- BullMQ worker, EventEmitter map
    stream.ts                 -- SSE helpers, emitter subscriptions
  tools/
    definitions.ts            -- staticTools array (prepare_search, run_queries, embed_repository)
    index.ts                  -- routeToolCall switch
    prepare-search.ts         -- file tree fetch, size/count limit checks, caching
    run-queries.ts            -- parallel sub-queries, dedup, Haiku rerank, context injection
    embed-repository.ts       -- embedding trigger with SSE progress
    finalize-response.ts      -- deduplicateResults, mergeByFile, buildFinalContext utilities
  prompts/
    system-prompt.ts          -- system prompt
  store/
    conversation.store.ts     -- message history (Redis, 2hr TTL)
    budget.store.ts           -- weekly + per-conversation cost tracking
    repo.store.ts             -- repo metadata, embedding counts
    tool.store.ts             -- tool result cache
  clients/
    code-librarian-client.ts  -- typed HTTP client for the code-librarian API
  infra/
    redis.ts                  -- ioredis client init
    queue.ts                  -- BullMQ queue, connection config
  auth/
    pow.ts                    -- challenge generation, PoW verification
  lib/
    logger.ts                 -- Pino logger
    tracing.ts                -- withSpan OpenTelemetry helper
    instrumentation.ts        -- OTel + Langfuse SDK init
```

## Setup

```bash
cp .env.example .env
# fill in .env

npm install
npm run dev       # tsx, no compile step
npm run build     # tsc -> dist/
npm start         # node dist/server.js
```

## Environment variables

| variable | required | description |
|---|---|---|
| `ANTHROPIC_API_KEY` | yes | Anthropic API key |
| `CL_API_URL` | yes | Base URL of the code-librarian API |
| `CL_API_KEY` | yes | API key for the code-librarian API |
| `REDIS_URL` | no | Redis connection string (default: `redis://localhost:6379`) |
| `PORT` | no | HTTP port (default: `3000`) |
| `CORS_ORIGINS` | no | Comma-separated allowed origins |
