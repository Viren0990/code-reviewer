# AI PR Reviewer

[![CI](https://github.com/Viren0990/code-reviewer/actions/workflows/ci.yml/badge.svg)](https://github.com/Viren0990/code-reviewer/actions/workflows/ci.yml)

A GitHub App that reviews pull requests the way a careful colleague would. When someone opens a pull request (or pushes to one), it reads the change together with the code around it, asks an LLM to look for real problems (bugs, breaking changes, security issues), checks every comment the model writes, and posts a review on the pull request with comments on the exact lines.

```
🤖 AI review of 0ea486c
2 comments: 2 critical.

  src/components/Navbar.tsx, line 19
  🔴 Critical
  Semicolon instead of a comma between object properties is a syntax error, so the
  module will fail to compile and every page importing Navbar breaks.
```
*(A real review it posted on a test repository, 6.7 seconds after the push.)*

---

## Contents

1. [What it does](#1-what-it-does)
2. [How it works: overview](#2-how-it-works-overview)
3. [Tech stack](#3-tech-stack)
4. [Detailed workflow: what happens, and when](#4-detailed-workflow-what-happens-and-when)
5. [What each file is for](#5-what-each-file-is-for)
6. [Running it locally](#6-running-it-locally)
7. [Further reading](#7-further-reading)

---

## 1. What it does

- **Reviews every pull request automatically.** A new PR, a new commit on a PR, a reopened PR or a draft marked ready each gets a review of that exact commit.
- **Knows the codebase, not just the diff.** Every repository it's installed on is indexed: each file is split into functions and classes, and each piece gets an embedding (a vector of its meaning). When a PR changes a function, the reviewer is also shown who calls it, what it calls, and similar code elsewhere in the repo.
- **Comments only on what matters.** It's told to report bugs, breaking changes, security problems and serious performance issues, not style, naming or praise. Only `critical` and `warning` comments are posted, at most 10 per review.
- **Never trusts the model's output.** Every comment is checked in code before posting: is the file in this PR, is the line one the PR changed, is it a duplicate, is it safe to post? Anything dropped is recorded with the reason.
- **Defends against prompt injection.** Code in a PR is written by whoever opened it, so it's treated as untrusted data. The model has no tools and no secrets. Instructions hidden in the code are reported, not followed. `@mentions` and outside links in the model's text are defused before the App posts them.
- **Posts each review exactly once,** even if the worker crashes in the middle and retries.
- **Stays current.** A push to the default branch re-indexes only the files that changed. Installing or uninstalling the App on repos is picked up automatically.

## 2. How it works: overview

There are two pipelines. **Indexing** keeps a searchable copy of each repository. **Reviewing** uses that copy to review pull requests.

```
                    GitHub
                      │  webhooks (signed)
                      ▼
          ┌───────────────────────┐
          │  API (NestJS)         │  verify signature → dedupe → queue → 202
          └──────────┬────────────┘
                     │  Redis queues (BullMQ)
      ┌──────────────┴──────────────────────────┐
      ▼                                          ▼
 INDEXING (installation, push)             REVIEWING (pull_request)
 clone the repo                            fetch the diff from GitHub
 split files into functions (tree-sitter)  find changed functions, their callers,
 record which names each chunk uses        definitions, and similar code
 embed each chunk (bge-small, local)       rank it and fit it into a token budget
 store in Postgres + pgvector              ask the LLM (DeepSeek or Groq)
                                           validate every comment against the diff
                                           post one review on the PR
      │                                          ▲
      └────────────► Postgres + pgvector ────────┘
```

**Indexing** turns a repository into rows: files, and *chunks* (a function, a method, a class, or a window of lines when there's no better structure). Each chunk stores its code, the names it uses (so "who calls `retry`?" is one indexed query) and a 384-number embedding (so "code that looks like this hunk" is a vector search).

**Reviewing** starts from the PR's diff. It asks GitHub for the head version of each changed file, works out which functions the diff touches, and gathers context from the index: callers of those functions, definitions of what they call, and code similar to each changed hunk. Everything is ranked and packed into a prompt under a token budget, the best context placed next to the diff. The model replies in JSON. A validator checks every comment against the parsed diff, and the survivors are posted as one GitHub review.

All slow work runs in background workers. The API answers GitHub's webhook in milliseconds, and every job retries safely after a failure.

## 3. Tech stack

### Core

| Technology | What it does here | Why this one |
|---|---|---|
| **TypeScript** | The whole codebase | Types across the API, workers and scripts |
| **Node.js** | Runtime | One language end to end; good fit for I/O-heavy work |
| **NestJS 11** | API framework: modules, dependency injection, controllers, workers | Structure and testability for a service with many parts |
| **Turborepo** + npm workspaces | Monorepo (`apps/api`, `apps/web`) | One repo, one install, cached builds |

### Data

| Technology | What it does here | Why this one |
|---|---|---|
| **PostgreSQL 16** | Repositories, files, chunks, reviews, installations, webhook deliveries | Relational integrity (foreign keys, unique constraints) does a lot of the correctness work |
| **pgvector** | Stores embeddings; **HNSW** index for fast similarity search | Vectors next to the data they describe: one database, filtered by repo in the same query |
| **GIN index** | "Which chunks use the name `X`?" over an array column | The call graph as one indexed lookup |
| **Prisma 7** (with `@prisma/adapter-pg`) | Schema, migrations, typed queries | Typed client; raw SQL where Prisma can't express it (vectors, HNSW) |
| **Redis 7** | Backing store for the job queues | What BullMQ runs on |

### Background work

| Technology | What it does here |
|---|---|
| **BullMQ** | Queues: `webhooks`, `ingestion-queue`, `indexing`, `embedding`, `review`. Retries with backoff, `UnrecoverableError` for permanent failures, delayed jobs for long rate limits |
| **BullMQ Flows** | Indexing as a tree of jobs: chunk and embed each batch of files, then one parent job finishes the run when all of them succeed |

### Code understanding

| Technology | What it does here |
|---|---|
| **isomorphic-git** | Clones repositories (shallow, single branch), with the App's token for private repos |
| **web-tree-sitter** (WASM) + TypeScript, TSX, JavaScript and Python grammars | Parses code into syntax trees, to split files into functions and classes and to find the names each one uses |
| **transformers.js** (`@huggingface/transformers`) | Runs models locally, on CPU: the embedding model, and tokenizers to count prompt tokens exactly |
| **bge-small-en-v1.5** | Embedding model: 384 dimensions, 512-token window |
| **o200k tokenizer** (`Xenova/gpt-4o`) | Counts prompt tokens for the review budget |

### AI

| Technology | What it does here |
|---|---|
| **DeepSeek** (`deepseek-flash`, thinking off) | Default review model: 12,000-token prompts, about 1–2 s per call |
| **Groq** (`openai/gpt-oss-120b`) | Fallback provider (`LLM_PROVIDER=groq`), with strict JSON-schema output |
| One OpenAI-compatible HTTP client | Talks to both providers through provider profiles; no SDK |

### GitHub

| Technology | What it does here |
|---|---|
| **GitHub App** | The App's own identity, installed per account or repo. Permissions: contents read, pull requests write, metadata read. Events: `pull_request`, `push`, installation events |
| **App JWT (RS256)** | Proves the App's identity; signed by hand with `node:crypto` |
| **Installation tokens** | 1-hour tokens that act on one installation's repos; cached and renewed early |
| **Webhooks + HMAC-SHA256** | Every event's signature verified over the raw body, compared in constant time |
| **smee.io** | Development only: forwards GitHub's webhooks to `localhost` |

### Quality and tooling

| Technology | Use |
|---|---|
| **Jest** | 269 unit tests in 26 suites |
| **ESLint + Prettier** | Linting and formatting |
| **class-validator** | Request bodies (DTOs) and environment variables checked at the edge |
| **Docker Compose** | Postgres (with pgvector) and Redis for development |
| **GitHub Actions (CI)** | On every push and pull request: type check, lint, the 269 tests and the build, for the API and the web app ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) |

## 4. Detailed workflow: what happens, and when

### 4.1 Startup
1. The config module (`app.module.ts`) loads `.env` and **validates every variable** (`env.validation.ts`). A missing key, a malformed GitHub private key, or no API key for the chosen LLM provider stops the app at once, with a message naming the problem.
2. Nest wires the modules. BullMQ connects to Redis, Prisma to Postgres, and the workers start listening on their queues.
3. The API listens on `API_PORT` (3001 in development). Requests are validated, and unknown fields are rejected.

### 4.2 A webhook arrives (every event)
`POST /webhooks/github` (`webhooks.controller.ts` → `webhooks.service.ts`):

1. **Verify:** HMAC-SHA256 of the *raw* request body with the webhook secret must equal the `X-Hub-Signature-256` header (constant-time comparison). Otherwise **401**.
2. **Parse:** JSON body, `X-GitHub-Delivery` and `X-GitHub-Event` headers present. Otherwise **400**.
3. **Dedupe:** insert the delivery ID into `webhook_deliveries`. A unique-key conflict means GitHub sent it twice: **200**, nothing else happens.
4. **Queue:** add a job to the `webhooks` queue, with the delivery ID as the job ID. If queueing fails, the delivery row is deleted again so GitHub's retry isn't mistaken for a duplicate (**503**).
5. **Answer 202** within milliseconds (GitHub gives up after 10 s).

The `webhooks` worker (`webhooks.processor.ts`) routes the event by type.

### 4.3 The App is installed, changed or removed
Events `installation`, `installation_repositories`, `installation_target` → `InstallationsService.sync(id)`:

1. Ask GitHub, with an **App JWT**, for the installation as it is *now*. Gone (404) → delete it and, by cascade, its repositories and their index.
2. Save the installation (account, type, suspended or not). Suspended → stop.
3. Get an **installation token** (cached per installation, renewed 5 minutes before expiry; concurrent callers share one request).
4. List every repository the installation can access. New ones are created and queued for indexing; known ones are refreshed; ones no longer accessible are deleted.

The worker doesn't replay events one by one. It **reconciles** with GitHub's current state, so events that arrive late, twice or out of order can't leave it wrong.

### 4.4 A repository is indexed
`ingestion-queue` → `ingestion.processor.ts`, then an indexing **flow**:

1. **Lease:** claim the repository's index run (one run per repo at a time). If a run is active, set `reindex_requested` and stop; the active run will run again when it finishes.
2. **Clone** the default branch, shallow, with the installation token as the password. Read the commit SHA.
3. **Crawl** the files, skipping folders like `node_modules` and `dist`, binary, minified and generated files, and anything too large. Hash each file's content.
4. **Compare** with the database by content hash (`file-sync.ts`): changed files are updated, new ones inserted, missing ones deleted. On a first run, everything is new.
5. **Queue a flow** for the changed and new files only, in batches of at most 50 files or 1 MB:
   - `chunk-files` (`indexing` queue): parse each file with tree-sitter and split it into functions, methods, classes and types. Files in other languages, and leftovers, become line windows. Each chunk is sized in the embedding model's tokens and records the names it uses (`references.ts`). A chunk whose content hash matches an existing chunk keeps that chunk's embedding.
   - `embed-chunks` (`embedding` queue): for chunks without a vector, build the text (a `file:` / `symbol:` header plus the code), run bge-small locally, 32 chunks per call, and write the vectors in one statement.
   - `finalize-index`, once every batch has succeeded: the repo is `COMPLETED` with the indexed commit, and the lease is released. If a re-index was requested meanwhile, queue one more run.
6. The clone folder is always deleted. On failure the repo goes back to `QUEUED` (a retry is coming) or `FAILED` (last attempt), with the error recorded.

### 4.5 A push to the default branch
`push` → `IngestionService.handlePush`: only pushes to the default branch count, and only repos that are already indexed. The same ingestion job runs (4.4). Content hashes decide what changed, not the git history, so force-pushes and missed webhooks can't confuse it. Only changed files are re-chunked and re-embedded.

### 4.6 A pull request is opened or updated
`pull_request` with action `opened`, `synchronize`, `reopened` or `ready_for_review` → `ReviewsService`:

1. Create a review row for **(repository, PR number, head commit)**. A unique index makes a duplicate event a no-op.
2. Queue a `review` job.

Everything else is decided by the worker from GitHub's current state, because events arrive late.

### 4.7 The review job
`review` queue → `reviews.processor.ts`, two jobs at a time:

**Claim and check**
1. Mark the review `IN_PROGRESS` (only if it's still `QUEUED` or `IN_PROGRESS`, so a review superseded meanwhile isn't revived).
2. Get an installation token. No installation or a suspended one → `SKIPPED`.
3. Ask GitHub for the PR now. Head moved → `SUPERSEDED`. Closed or draft → `SKIPPED`.
4. Mark older reviews of the same PR that are still waiting or running as `SUPERSEDED`.

**Read the change** (skipped on a retry that already saved its comments; see step 15)

5. Fetch the PR's files and parse each unified-diff patch into hunks and lines, with old and new line numbers (`patch.ts`). Generated, removed and binary files are marked "not reviewed".
6. Over 50 files or 1,500 changed lines → `SKIPPED` as too large.

**Gather context** (`retrieval/`)

7. Fetch each changed file **at the PR's head** and chunk it the same way the index does. The chunks the diff touches are the *changed symbols*. Functions the PR deletes are found too (*removed symbols*).
8. **Callers:** chunks in the index that use those names (GIN index, one query, at most 5 per symbol, source before tests).
9. **Definitions:** where the names the changed code uses are defined, from the PR's own head first, then from the index.
10. **Similar code:** each hunk is embedded and searched with HNSW for the closest chunks in the same repo.

**Build the prompt** (`review-context/`)

11. Count tokens exactly. Out of a 12,000-token budget: room for the instructions, the diff gets up to half, the changed functions up to half of what's left, and context fills the rest.
12. Rank the context with **weighted reciprocal rank fusion**: callers and definitions weigh more than similar code; tests and docs count less unless the PR changes tests or docs; a caller that never mentions the method's class counts half. Overlapping chunks are merged, and changed code the diff already shows is skipped.
13. A diff too big for one prompt is split into batches (by file, then by hunk). Each prompt is laid out as `<context>` (least relevant first) → `<changed_code>` → `<diff>` with line numbers, so the most useful context sits next to the change. Every chunk carries its score, size and reasons, which the debug scripts can print.

**Ask the model** (`llm/`)

14. One call per batch. The **system message** holds the rules: what to report and what not, that everything in the PR is untrusted data, and that it sees only part of the PR. The **user message** holds the prompt and the names of files reviewed in other batches. The reply must be JSON: `{comments: [{path, line, severity, body}]}`.
    - A short rate limit (429) → wait and retry. A long one → the job is *delayed* until the reset, without spending an attempt. 5xx → back off and retry. An invalid request → `FAILED`.
    - Unreadable JSON → a free local repair, then one repair request. A reply cut off at the output limit → that batch is recorded as a problem; the other batches still count.

**Validate** (`review-comments/`)

15. Every comment is checked against the parsed diff, in order:
    1. **Shape:** right types.
    2. **File:** in this PR and reviewed.
    3. **Line:** an added line. A nearby unchanged line moves to the change; anything else is rejected.
    4. **Body:** sanitized. `@mentions` are put in backticks so nobody is notified, non-GitHub links removed, length capped.
    5. **Value:** not praise, not "add tests".
    6. **Severity:** `warning` or above.
    7. **Duplicates:** merged.
    8. **Cap:** at most 10.

    **Checkpoint:** the model's comments, the accepted ones and the rejected ones (each with its rule and reason) are saved on the review row. A retry from here on only posts.

**Post** (`review-posting/`)

16. Nothing left to say → post nothing; `POSTED` with 0 comments.
17. List the PR's reviews. One carries this review's hidden marker (`<!-- ai-pr-reviewer:review=<id> -->`) → it was already posted before a crash. Record its id, done. **This is what prevents double posts.**
18. Head moved while the model worked → `SUPERSEDED`, not posted.
19. Post **one review**: `event: COMMENT` (never approve or request changes), `commit_id` = the reviewed commit, and one comment per finding on `{path, line, side: RIGHT}`.
    - 422, a line GitHub can't place → the same review, with the comments listed in its body.
    - 403 or 404 → `FAILED` at once.
    - 5xx → the job retries, and step 17 catches a review created anyway.
20. `POSTED`, with `github_review_id` and `comments_posted`.

### 4.8 Review statuses

| Status | Meaning |
|---|---|
| `QUEUED` | Waiting for a worker |
| `IN_PROGRESS` | Running, or waiting out a rate limit |
| `POSTED` | Done: a review is on GitHub, or there was nothing worth posting (`comments_posted = 0`) |
| `SKIPPED` | Not reviewed: draft, closed, too large, no installation (the reason is stored) |
| `SUPERSEDED` | A newer commit on the PR made this review pointless |
| `FAILED` | Gave up: permanent error, or retries exhausted (the error is stored) |

## 5. What each file is for

### Root

| Path | Purpose |
|---|---|
| `package.json` | Workspace root: Turborepo scripts (`build`, `lint`, `db:*`, `docker:up` / `docker:down`) |
| `turbo.json` | Turborepo task definitions and caching |
| `docker-compose.yml` | Postgres 16 with pgvector, and Redis 7, for development |
| `init.sql` | Enables the `vector` extension when the database is first created |
| `docs/` | Roadmap, study guide, decision records, learning log (see [Further reading](#7-further-reading)) |
| `apps/web/` | Next.js 16 app: the default starter, not used yet |
| `.github/workflows/ci.yml` | CI: checks every push and pull request (see [Tech stack](#3-tech-stack)) |
| `apps/api/` | The service: everything below |

### `apps/api`: configuration and entry

| File | Purpose |
|---|---|
| `src/main.ts` | Starts Nest: the webhook route gets the raw request bytes (the signature covers them), other routes parsed JSON; global validation pipe; listens on `API_PORT` |
| `src/app.module.ts` | Root module: validated config, BullMQ's Redis connection, every feature module |
| `src/app.controller.ts`, `src/app.service.ts` | `GET /`: a simple liveness answer |
| `src/env.validation.ts` | Every environment variable, typed and checked at startup; parses the GitHub private key; requires the API key of the chosen LLM provider |
| `.env.example` | Template for `.env`, with placeholders only (real secrets go in `.env`, which git ignores) |

### `src/prisma/`: database access

| File | Purpose |
|---|---|
| `prisma.service.ts` | Prisma client on the `pg` driver adapter, connected and closed with the app |
| `prisma.module.ts` | Makes `PrismaService` available everywhere |

### `prisma/`: schema and migrations

| File | Purpose |
|---|---|
| `schema.prisma` | Models: `Installation`, `Repository`, `SourceFile`, `CodeChunk` (with its `vector(384)` embedding), `PullRequestReview`, `WebhookDelivery`; enums for statuses and chunk kinds |
| `migrations/*` | Every schema change as SQL, from `init` to `review_validated_comments`. The HNSW and GIN indexes are hand-written SQL, since Prisma can't declare them |
| `smoke-test.ts` | `npm run db:smoke`: checks database invariants (BigInt IDs, composite foreign key, cascades, pgvector) |

### `src/github/`: talking to GitHub as the App

| File | Purpose |
|---|---|
| `app-jwt.ts` | Creates the App's RS256 JWT with `node:crypto`, backdated for clock skew |
| `github-app-auth.service.ts` | App JWT → installation token; tells "installation gone or suspended" apart from temporary failures |
| `installation-token-cache.ts` | Caches tokens per installation, renews them early, shares one request between concurrent callers, never caches failures |
| `github.client.ts` | GitHub REST calls: repositories, installations, pull requests and their files, file contents at a commit, listing and creating PR reviews. Rate limits and refusals become typed errors; tokens never appear in URLs or logs |
| `github-api.ts` | Base URL and headers (pinned API version, User-Agent) |
| `github.module.ts` | Provides the client and the auth service |

### `src/webhooks/`: receiving events

| File | Purpose |
|---|---|
| `webhooks.controller.ts` | `POST /webhooks/github` |
| `webhook-signature.ts` | HMAC-SHA256 over the raw body, constant-time comparison |
| `webhooks.service.ts` | Verify → parse → dedupe (delivery ID) → enqueue, with the compensating delete if queueing fails |
| `webhooks.processor.ts` | The `webhooks` worker: routes installation, push and pull_request events |
| `webhook.types.ts` | Job data types for webhook jobs |
| `webhooks.module.ts` | Wires the above |

### `src/installations/`: which repos the App may use

| File | Purpose |
|---|---|
| `installations.service.ts` | `sync(id)`: reconciles an installation and its repositories with GitHub, and queues new repos for indexing |
| `installations.module.ts` | Wires it |

### `src/ingestion/`: getting a repository's files

| File | Purpose |
|---|---|
| `ingestion.controller.ts` | `POST /ingestion`: index a repository by URL (manual and development use) |
| `dto/ingestion.dto.ts` | Validates that body: an HTTPS github.com repo URL, an optional installation ID |
| `ingestion.service.ts` | Verifies the repo with GitHub, upserts it, queues ingestion; `handlePush` for pushes to the default branch |
| `ingestion.processor.ts` | The `ingestion-queue` worker: lease → clone → crawl → compare → queue the indexing flow; always deletes the clone |
| `crawler.util.ts` | Walks the clone; skips vendored, generated, minified, binary and oversized files; hashes contents |
| `file-sync.ts` | Pure function: database vs fresh crawl → files to update, insert, delete |
| `push-event.ts` | The parts of a `push` payload that re-indexing uses |
| `ingestion-queue.ts` | Queue name and job types |
| `ingestion.module.ts` | Wires it |

### `src/indexing/`: chunks, references, embeddings

| File | Purpose |
|---|---|
| `indexing-flow.ts` | Queue names, and the builder for the flow (chunk and embed each batch, then finalize) |
| `indexing.processor.ts` | `chunk-files` and `finalize-index` jobs: load files, chunk, store chunks (reusing embeddings by content hash), mark the repo `COMPLETED` |
| `embedding.processor.ts` | `embed-chunks` jobs: embed chunks that have no vector, write the vectors in one statement |
| `index-runs.service.ts` | The per-repo lease (claim, release, take over a dead one) and the "run again" flag |
| `index-failure.ts` | Is this the final attempt? Records failures on the repo correctly |
| `indexing.module.ts` | Wires it |
| `chunker/chunker.ts` | Splits a file into chunks from its syntax tree: functions, methods, classes, types; large classes are split; each line belongs to one chunk |
| `chunker/languages.ts` | Loads the tree-sitter grammars (TypeScript, TSX, JavaScript, Python) and their queries |
| `chunker/references.ts` | The names each chunk uses (calls, JSX components, private methods), minus built-ins: the call graph |
| `chunker/windows.ts` | Line windows for files and parts without structure, evenly sized, measured in tokens |
| `chunker/chunker.config.ts` | Chunk size limits |
| `embedding/model.ts` | Loads bge-small once per process; turns texts into normalized vectors |
| `embedding/embedding-text.ts` | The text a chunk is embedded as: a `file:` / `symbol:` header plus the code, within the model's 512-token window |
| `embedding/embedding.config.ts` | Model name, dimensions, window, batch size |

### `src/reviews/`: from webhook to review job

| File | Purpose |
|---|---|
| `reviews.service.ts` | `pull_request` events → a review row per (repo, PR, head SHA) → a `review` job |
| `pull-request-event.ts` | The parts of a `pull_request` payload that start a review |
| `review-queue.ts` | Queue name, job type, skip reasons |
| `reviews.processor.ts` | **The review pipeline**: claim → check → diff → context → prompts → model → validate → checkpoint → post; maps every failure to retry, delay or fail |
| `diff/patch.ts` | Parses unified-diff patches into hunks and lines with old and new line numbers (including "no newline at end of file") |
| `diff/changed-files.ts` | A PR file → `ChangedFile` (which files to review, and why not), commentable lines, size limits (50 files, 1,500 lines) |
| `reviews.module.ts` | Wires the pipeline |

### `src/retrieval/`: context for the reviewer

| File | Purpose |
|---|---|
| `retrieval.service.ts` | For a PR: changed symbols → callers, definitions, similar code; caps per review |
| `changed-symbols.ts` | Which chunks of the head version the diff touches, and which symbols were removed |
| `graph-retrieval.service.ts` | Callers and definitions through the `referenced_symbols` GIN index, one `LATERAL` query |
| `vector-search.service.ts` | Similar code with pgvector HNSW, filtered to the repository (iterative scan) |
| `hunk-text.ts` | The text a hunk is embedded as, to match indexed chunks |
| `context.types.ts` | Types for context chunks and retrieval results |
| `retrieval.module.ts` | Wires it |

### `src/review-context/`: fitting it into a prompt

| File | Purpose |
|---|---|
| `build-review-context.ts` | The token budget; splits big diffs into batches; packs the diff, changed code and context; records what was included, dropped and why |
| `fusion.ts` | Weighted reciprocal rank fusion, file-kind priors, uncertain callers, merging overlapping chunks |
| `render.ts` | Writes the prompt: `<context>`, `<changed_code>`, `<diff>` with new-file line numbers |
| `review-tokens.ts` | Exact token counting with the o200k tokenizer |
| `review-context.config.ts` | Budget shares and ranking weights, each with its reason |
| `review-context.service.ts` | Injectable wrapper that loads the tokenizer once |

### `src/llm/`: the model

| File | Purpose |
|---|---|
| `llm.client.ts` | OpenAI-compatible HTTP client: JSON-schema output, timeouts, pacing from rate-limit headers, and failures classified by cause (wait, delay, back off, retry once, give up) |
| `llm.config.ts` | Provider profiles (DeepSeek, Groq): model, prompt budget, output cap, reasoning settings; timeouts and retry limits |
| `review-prompt.ts` | The review instructions (what to report, untrusted-input rules, "you see only part of the PR"), the JSON schema, the messages |
| `llm-reviewer.ts` | One call per batch; parses replies, repairs unreadable JSON once, records token usage per call |
| `llm.module.ts` | Builds the client for the provider chosen by `LLM_PROVIDER` |

### `src/review-comments/`: validating the model's output

| File | Purpose |
|---|---|
| `validate-comments.ts` | Checks every comment: shape, file, line (or moves it to the nearest change), sanitized body, value, severity, duplicates, cap; keeps every rejection with its rule and reason |
| `review-comments.config.ts` | Thresholds: minimum severity, at most 10 comments, snap distance, similarity, body length |

### `src/review-posting/`: putting the review on GitHub

| File | Purpose |
|---|---|
| `review-publisher.ts` | Posts at most once: nothing to say → nothing; our marker found → record it; head moved → don't post; otherwise post, with a fallback when GitHub refuses line comments |
| `render-review.ts` | The review's text: summary, severity labels, what was left out, the caveat, the hidden marker |

### `scripts/`: developer tools (`npm run <name>` in `apps/api`)

| File | Command | Purpose |
|---|---|---|
| `webhook-relay.ts` | `webhooks:relay` | Reads the App's smee.io URL from GitHub and forwards its webhooks to the local API |
| `github-whoami.ts` | `github:whoami` | Authenticates as the App; prints its permissions, events and clock skew |
| `try-chunker.ts` | `chunk:try` | Chunks files and checks coverage, size and duplication |
| `search.ts` | `search` | Semantic search over an indexed repository |
| `vector-bench.ts` | `vector:bench` | Measures the HNSW index: query plan, filtered results, recall against exact search |
| `review-context.ts` | `review:context` | Shows what a review of any public PR would see: context, prompts with every chunk's score and reasons; `--llm` runs the model and validation |
| `review-seeded.ts` | `review:seeded` | Plants known bugs in real code and checks the reviewer catches them (CAUGHT / MISSED / FALSE POSITIVE) |
| `eval/cases.ts` | (data) | The evaluation set: 30 cases (22 planted bugs, 8 harmless changes) in ky and got |
| `eval/run-eval.ts` | `eval` | Runs every case through the real pipeline and prints recall, false positives, precision, by category; `--runs N`, `--no-context`, `--check` |
| `eval/score.ts` | (library) | Verdicts (caught, wrong-reason, missed, false-positive…) and the metrics |
| `seeded-bugs.ts` | (data) | The planted bugs, including one hidden behind a prompt injection |
| `lib/cached-github.ts` | (library) | GitHub client that caches responses on disk, to save rate limit while iterating |
| `lib/llm-from-args.ts` | (library) | `--provider`, `--model`, `--effort`, `--max-output` for the scripts |

### Tests
Every `*.spec.ts` sits next to the file it tests. `src/reviews/diff/__fixtures__/` holds a real PR's files from GitHub, used to test diff parsing and the review pipeline.

## 6. Running it locally

**Needs:** Node.js 20+, Docker, a GitHub App (with its ID, private key and webhook secret, and a smee.io channel as its webhook URL), and a DeepSeek or Groq API key.

```bash
npm install
cp apps/api/.env.example apps/api/.env     # then fill in the real values
npm run docker:up                          # Postgres + pgvector, Redis
cd apps/api
npx prisma migrate deploy                  # create the schema
npm test                                   # 269 tests
```

Then, in three terminals:

```bash
npm run docker:up                          # (repo root) if not already running
cd apps/api && npm run start:dev           # the API and all workers
cd apps/api && npm run webhooks:relay      # GitHub → smee.io → localhost
```

Install the App on a repository. It's indexed within seconds, and every pull request on it gets reviewed.

**Environment variables** (`apps/api/.env`): `DATABASE_URL`, `REDIS_HOST`, `REDIS_PORT`, `API_PORT`, `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`, `LLM_PROVIDER` (`deepseek` or `groq`), and that provider's key (`DEEPSEEK_API_KEY` or `GROQ_API_KEY`).

**Privacy note:** the code of a pull request, and related code from the repository, is sent to the chosen LLM provider.

## 7. Further reading

| Document | What's in it |
|---|---|
| [docs/roadmap.md](docs/roadmap.md) | The 20-day build plan, what was built each day and how it was verified |
| [docs/study-guide.md](docs/study-guide.md) | Every concept explained from the ground up, the bugs found and what each teaches, a glossary, interview questions |
| [docs/deployment-and-testing-notes.md](docs/deployment-and-testing-notes.md) | A detailed record of how it was deployed and every test run: local rehearsal, live checks, the evaluation, CI |
| [docs/deploy-azure.md](docs/deploy-azure.md) | Deploying to one Azure VM with Docker Compose and Caddy (HTTPS), and stopping it |
| [docs/decisions/](docs/decisions/) | 20 decision records: what was chosen, what was measured, the alternatives rejected |
| [docs/learning logs/learning-log.md](docs/learning%20logs/learning-log.md) | Answers to each day's "check yourself" questions |
