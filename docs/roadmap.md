# Roadmap: AI PR Reviewer (learn while building)

Each day teaches a few concepts and turns them into working code. Read the concepts, build the feature, then answer **Check yourself** in [learning-log.md](learning%20logs/learning-log.md) in your own words. Record any real design choice as a decision in [decisions/](decisions/).

> **Source of this plan.** Days 0–10 come from [study-guide.md](study-guide.md) §0 and its "What's next" section, and match the code. Three later days are fixed by notes in the docs and code: Day 11 re-indexes on push, Day 14 is vector search, Day 16 is the LLM (Groq). The rest of Days 12–20 was rebuilt on 2026-12-09 to fit those notes, because the original plan was lost. The study guide mentions "Day 23 of the plan", so the original was longer than 20 days; this version is more compressed.

---

## What we're building

A **GitHub App that reviews pull requests with AI**. When a PR is opened, it fetches the diff and retrieves related code from the whole repo (the definitions the PR uses, the callers of what it changed, and similar code). This is RAG. An LLM reviews the diff with that context, and the app posts comments on the exact lines.

```
INDEXING (in advance)   clone → crawl → chunk → embed → store       Days 0–6, kept fresh on Day 11
GITHUB APP              register → webhooks → tokens → lifecycle    Days 7–10
REVIEWING (every PR)    diff → changed symbols → retrieve → LLM     Days 12–18
                        → validate → post comments
SHIP                    reliability, evaluation, deploy              Days 19–20
```

**Stack:** Turborepo · NestJS · Postgres + pgvector · Prisma 7 · Redis + BullMQ · isomorphic-git · web-tree-sitter · Groq

---

## Progress

| Day | Topic | Status |
|---|---|---|
| 0 | Ingestion pipeline: queues and workers | ✅ Done |
| 1 | Configuration and migrations | ✅ Done |
| 2 | Data model and the trust boundary | ✅ Done |
| 3 | Parsing and chunking with tree-sitter | ✅ Done |
| 4 | Symbol references and a GIN index | ✅ Done |
| 5 | BullMQ Flows: chunker into the pipeline | ✅ Done |
| 6 | Embeddings | ✅ Done |
| 7 | GitHub App: registration and JWTs | ✅ Done |
| 8 | Signed webhooks | ✅ Done |
| 9 | Installation tokens | ✅ Done |
| 10 | Installation lifecycle | ✅ Done |
| 11 | Incremental re-indexing on push | ✅ Done |
| 12 | PR webhooks and diff parsing | ✅ Done |
| 13 | Changed symbols and graph retrieval | ✅ Done |
| 14 | Vector search | ✅ Done |
| 15 | Context assembly and the token budget | ✅ Done |
| 16 | The LLM review (Groq) | ✅ Done (DeepSeek by default, Groq as fallback) |
| 17 | Validating LLM output | ✅ Done |
| 18 | Posting the review to GitHub | ✅ Done (verified live on GitHub) |
| 19 | Reliability and observability | ⏭️ **Next** (the only day left) |
| 20 | Evaluation and deployment | ✅ Done (evaluation 2026-12-29, deployed on Azure 2026-12-30) |

**Days 4–6 verified on 2026-12-14** against real Postgres and Redis, by ingesting `sindresorhus/ky` (112 files → 1,400 chunks, all embedded):
- `referenced_symbols @> ARRAY['isHTTPError']` finds its caller, and `EXPLAIN` shows the GIN index being used.
- Re-ingesting gives the same 1,400 chunks: no duplicates.
- A chunk job forced to fail retries 3 times, fails both parents without running them, and marks the repo `FAILED` with the reason.
- Prisma sees no drift after the hand-written `NOT NULL`.
- Search finds the right code (`timeout`, `#retryFromError`), **but docs and tests outrank source code** when everything is searched together: handled on Day 15 with a ranking prior (−57% test/docs tokens where the budget binds).

---

## Part 1: Indexing

### Day 0: Ingestion pipeline ✅
- **Concepts:** accept-now-work-later (HTTP 202), job queues, workers, retries with exponential backoff, job progress, batched inserts under Postgres' bind-parameter limit.
- **Built:** `POST /ingestion` → BullMQ `ingestion-queue` → [ingestion.processor.ts](../apps/api/src/ingestion/ingestion.processor.ts) clones with isomorphic-git, crawls ([crawler.util.ts](../apps/api/src/ingestion/crawler.util.ts)), and saves `source_files` in batches.
- **Study:** study guide §2.

### Day 1: Configuration and migrations ✅
- **Concepts:** validating config when the app starts (fail fast), why `|| 'localhost'` is dangerous, `forRootAsync` with injected `ConfigService`, `migrate dev` vs `migrate deploy`, never editing an applied migration.
- **Built:** [env.validation.ts](../apps/api/src/env.validation.ts) and the Prisma migrations. Decision [001-config.md](decisions/001-config.md).
- **Study:** study guide §3.

### Day 2: Data model and the trust boundary ✅
- **Concepts:** entities and lifecycles, surrogate vs natural keys, constraints as rules the database enforces, indexes that come from your queries (the leftmost-prefix rule), composite foreign keys for safe denormalization, `@unique` as a race-free dedupe, expand → backfill → contract migrations, never trusting the client for facts you can check.
- **Built:** [schema.prisma](../apps/api/prisma/schema.prisma) (installations, repositories, source_files, code_chunks, reviews, webhook_deliveries) and `github-public.client.ts` (now [github.client.ts](../apps/api/src/github/github.client.ts)). Decision [002-data-model.md](decisions/002-data-model.md).
- **Study:** study guide §4–5.

### Day 3: Parsing and chunking ✅
- **Concepts:** why chunk, syntax trees, tree-sitter and WASM, tree-sitter queries, syntax-aware chunk boundaries, line windows with overlap, a size budget labeled as an estimate.
- **Built:** [chunker/](../apps/api/src/indexing/chunker/) (`chunkFile`, `splitIntoWindows`) and `npm run chunk:try`. Decision [003-chunking.md](decisions/003-chunking.md).
- **Study:** study guide §6.

### Day 4: Symbol references ✅
- **Concepts:** a code graph (who calls what), extracting call and identifier references with tree-sitter queries, Postgres arrays, **GIN indexes** and the `@>` / `&&` operators, why a B-tree can't index "array contains X".
- **Build:**
  - Extend `chunkFile` to fill `referencedSymbols` for each chunk: the functions, classes and types it uses. Leave out built-ins, the chunk's own name and local variables where you can.
  - Add a migration with a GIN index on `code_chunks.referenced_symbols`.
  - **Carry-over:** in the same migration, `ALTER TABLE code_chunks ALTER COLUMN referenced_symbols SET NOT NULL;`. The column is nullable today.
- **Done when:** unit tests show the right references for TS and Python samples, and `EXPLAIN` shows `WHERE referenced_symbols @> ARRAY['foo']` using the GIN index.
- **Built:** [references.ts](../apps/api/src/indexing/chunker/references.ts), reference queries in [languages.ts](../apps/api/src/indexing/chunker/languages.ts), migration `20261214090000_referenced_symbols_gin`, [chunker.spec.ts](../apps/api/src/indexing/chunker/chunker.spec.ts). Decision [004](decisions/004-symbol-references.md). Study guide §7.
- **Check yourself:** Why GIN and not B-tree here? What are false positives in name-based references (two functions named `get`), and why is that acceptable for retrieval?

### Day 5: BullMQ Flows ✅
- **Concepts:** parent and child jobs (`FlowProducer`), fan-out and fan-in, a parent that completes only when its children do, idempotent jobs (safe to run twice), keeping job payloads small (IDs only, never BigInt).
- **Build:** the ingest job becomes a parent with one child chunking job per batch of files. Chunk jobs write `code_chunks` and are idempotent: delete-then-insert per file, inside a transaction. The parent sets `indexStatus` to `COMPLETED`.
- **Done when:** ingesting a real repo fills `code_chunks`, and killing a worker mid-run, then retrying, leaves no duplicate chunks.
- **Built:** [indexing-flow.ts](../apps/api/src/indexing/indexing-flow.ts) (finalize ← embed ← chunk per batch), [indexing.processor.ts](../apps/api/src/indexing/indexing.processor.ts), [index-failure.ts](../apps/api/src/indexing/index-failure.ts). Decision [005](decisions/005-indexing-flow.md). Study guide §8.
- **Check yourself:** What happens to the parent if one child fails all its attempts? Why does the job carry a file ID and not the file's contents?

### Day 6: Embeddings ✅
- **Concepts:** what an embedding is, cosine similarity, model choice (the schema is `vector(384)`), tokenizers and real token limits vs our character estimate, quantization, batch embedding, storing `Unsupported` columns through raw SQL in Prisma.
- **Build:** an embedding service and an `embedding` queue that fills `code_chunks.embedding`. Store `contentHash` so Day 11 can skip chunks that are already embedded.
- **Carry-over:** replace `MAX_CHUNK_CHARS` with real token counts. Consider splitting windows evenly (no tiny tail windows) and merging very small `WINDOW` chunks.
- **Done when:** every chunk has an embedding, and a quick nearest-neighbour SQL query for a function name returns sensible chunks.
- **Built:** [embedding/](../apps/api/src/indexing/embedding/) (bge-small-en-v1.5, q8, local), [embedding.processor.ts](../apps/api/src/indexing/embedding.processor.ts), token budgets and even windows in [windows.ts](../apps/api/src/indexing/chunker/windows.ts), `npm run search`. Decision [006](decisions/006-embeddings.md). Study guide §9.
- **Check yourself:** What does the model do with text longer than its token limit? Why embed the symbol name and file path along with the code?

---

## Part 2: The GitHub App (Days 7–10)

### Day 7: Registering the App and authenticating as it ✅
- **Concepts:** GitHub Apps vs OAuth apps vs personal tokens, App permissions (least privilege: contents read, pull requests write, metadata), the App private key, **signing a JWT with RS256** to authenticate as the App, clock skew.
- **Build:** register the App (local tunnel such as smee.io or ngrok for webhooks), add `GITHUB_APP_ID` / `GITHUB_PRIVATE_KEY` / `GITHUB_WEBHOOK_SECRET` to env validation, and add a `GithubAppAuth` service that issues App JWTs.
- **Done when:** `GET /app` with your JWT returns your App.
- **Built:** App `viren-code-reviewer` (ID 6324662: contents read, pull requests write, metadata read; events `pull_request`, `push`). [app-jwt.ts](../apps/api/src/github/app-jwt.ts) (RS256 by hand with `node:crypto`), [github-app-auth.service.ts](../apps/api/src/github/github-app-auth.service.ts), required and parsed-at-startup `GITHUB_*` config, `npm run github:whoami`. Verified against GitHub on 2026-12-21. Decision [007](decisions/007-github-app-auth.md). Study guide §10.
- **Check yourself:** Why does the JWT expire within 10 minutes? Where does the private key live in production, and why never in git?

### Day 8: Signed webhooks ✅
- **Concepts:** HMAC-SHA256 signatures (`X-Hub-Signature-256`), why you must verify the **raw body** bytes, constant-time comparison (`timingSafeEqual`), replay and duplicate deliveries, answering within 10 seconds.
- **Build:** `POST /webhooks/github`: keep the raw body, verify the signature, insert into `webhook_deliveries` (P2002 → already seen, return 200), enqueue onto a `webhooks` queue, return 202.
- **Done when:** a bad signature gets 401, a redelivered webhook is processed once, and the endpoint answers in milliseconds.
- **Built:** `POST /webhooks/github` ([webhooks/](../apps/api/src/webhooks/)): HMAC over the raw body with `timingSafeEqual`, verify → dedupe → enqueue with a compensating delete, a raw body parser for this route only (25 MB) in `main.ts`, and a `webhooks` worker that routes by event. `npm run webhooks:relay` forwards the App's smee.io channel. Verified 2026-12-21 with GitHub's real `ping`, redelivered twice: processed once, then "duplicate". Decision [008](decisions/008-signed-webhooks.md). Study guide §11.
- **Check yourself:** Why is `JSON.stringify(req.body)` not the same as the raw body? Why must the comparison take constant time?

### Day 9: Installation tokens ✅
- **Concepts:** App JWT → **installation access token** (1 hour, scoped to the repos in an installation), caching tokens and refreshing before they expire, cloning private repos with a token, rate limits per installation.
- **Build:** a `getInstallationToken(installationId)` with a cache, and an authenticated client. The ingestion processor clones with `x-access-token:<token>` so private repos work. Make the token never appear in logs or `indexError`.
- **Done when:** a private repo in a test installation indexes end to end.
- **Built:** `getInstallationToken` in [github-app-auth.service.ts](../apps/api/src/github/github-app-auth.service.ts) with [installation-token-cache.ts](../apps/api/src/github/installation-token-cache.ts) (one token per installation, renewed 5 minutes early, concurrent callers share one request, failures not cached). The clone passes the token through isomorphic-git's `onAuth`, never the URL. Deleted or suspended installations and private repos without one fail at once with `UnrecoverableError` (rate limits still retry). `GithubPublicClient` became [github.client.ts](../apps/api/src/github/github.client.ts) with an optional token. Unit-tested; **live check pending**: it needs the App installed on a test repo. Decision [009](decisions/009-installation-tokens.md). Study guide §12.
- **Check yourself:** Why not store installation tokens in Postgres? What does a leaked token let an attacker do, and for how long?

### Day 10: Installation lifecycle ✅
- **Concepts:** event-driven state machines; the `installation` (created, deleted, suspend, unsuspend) and `installation_repositories` (added, removed) events; why webhook events arrive out of order; soft vs hard delete.
- **Build:** handlers that upsert `installations`, set `suspendedAt`, cascade-delete on uninstall, and create a `repositories` row plus an ingestion job for each added repo.
- **Done when:** installing the App on a repo indexes it automatically, and uninstalling removes its data.
- **Built:** [installations.service.ts](../apps/api/src/installations/installations.service.ts): every `installation`, `installation_repositories` and `installation_target` event runs one `sync(installationId)` that asks GitHub for the current state and makes the database match (**reconcile, don't replay**), so late, duplicate and out-of-order events can't corrupt it. New repos are created with `create` (the unique index decides which concurrent sync queues ingestion), known ones are linked and refreshed, missing ones deleted; uninstall cascades. Unit-tested; **live check pending**: it needs the App installed on a test repo. Decision [010](decisions/010-installation-sync.md). Study guide §13.
- **Check yourself:** Why upsert instead of insert? What if `repositories.added` arrives before `installation.created`?

---

## Part 3: Reviewing (Days 11–18)

### Day 11: Incremental re-indexing on push ✅
- **Concepts:** diffing two commits (`indexedCommitSha` → new head), content hashes to skip unchanged files, renames and deletions, only default-branch pushes matter, and what happens when two pushes race.
- **Build:** a `push` webhook handler → re-index job: fetch changed paths (compare API or git), re-chunk and re-embed only changed files, delete removed ones, then update `indexedCommitSha`. Use a BullMQ job ID per repo so one repo never re-indexes twice at once (this also closes the re-ingest race in decision 005). Copy embeddings from old chunks with the same `content_hash` instead of recomputing them (decision 006).
- **Done when:** pushing a one-file change re-embeds only that file's chunks.
- **Built:** `push` to the default branch → the ingest job, which clones the newest commit and compares **content hashes** with `source_files` ([file-sync.ts](../apps/api/src/ingestion/file-sync.ts)): only added and changed files are re-chunked, and `chunk-files` copies vectors from old chunks with the same `content_hash`. One run per repo through a **lease** in the repo row ([index-runs.service.ts](../apps/api/src/indexing/index-runs.service.ts)): requests during a run set `reindex_requested` and become one follow-up run. This closes the decision 005 race. Verified 2026-12-21 on ky: 1 file changed + 1 added + 1 removed → 77 embeddings reused, 33 embedded; a full re-index with all vectors present embedded 0 in 4 s; 10 concurrent claims → 1 winner; 2 requests during a run → 1 rerun; a signed `push` webhook queued the re-index. Not yet tested with a real push from GitHub (needs the App installed). Decision [011](decisions/011-incremental-reindexing.md). Study guide §14.
- **Check yourself:** A force-push rewrites history so `indexedCommitSha` no longer exists. What do you do?

### Day 12: PR webhooks and diff parsing ✅
- **Concepts:** the `pull_request` events (opened, synchronize, reopened), the unified diff format (hunks, `@@ -a,b +c,d @@`), which lines can carry a comment, `head_sha` as the review's identity, superseding a stale review.
- **Build:** a PR webhook → `review` queue. Insert `pull_request_reviews` (the unique `repoId, prNumber, headSha` dedupes), mark older reviews of the PR `SUPERSEDED`, fetch the files and patch, and parse hunks into `{ path, newLine, text, type }`. Skip drafts, huge PRs and generated files with status `SKIPPED`.
- **Done when:** unit tests parse real diffs correctly, including renames, deleted files and "\ No newline at end of file".
- **Built:** [reviews/](../apps/api/src/reviews/): `pull_request` (opened, synchronize, reopened, ready_for_review) → a review row per head SHA → `review` queue. The worker asks GitHub for the PR's current head, closed and draft state, supersedes stale reviews, fetches the files and parses each patch ([patch.ts](../apps/api/src/reviews/diff/patch.ts)), then skips generated, removed and oversized PRs. The pipeline stops there for now (`SKIPPED`: "diff parsed; generating reviews arrives on Day 16"). Tests use a real `git diff` (edit, two hunks, new file, deleted file, rename, no newline on both sides) and ky PR #600's files from GitHub. Verified 2026-12-21: signed `pull_request` webhooks created one review and ignored the duplicate and `labeled`; the real PR and files API calls parse ky #600 and #700. Decision [012](decisions/012-pull-request-reviews.md). Study guide §15.
- **Check yourself:** Why key a review by `headSha` and not just the PR number? What happens if a review is still running when a new commit lands?

### Day 13: Changed symbols and graph retrieval ✅
- **Concepts:** mapping changed lines to the chunks (symbols) that contain them, a symbol's **definitions** (via `symbolName`) vs its **callers** (via `referenced_symbols`, using Day 4's GIN index), and why the PR's head code differs from the indexed default branch.
- **Build:** a `findChangedSymbols(diff)` using the head version of each changed file (run the chunker on it), then retrieve the definitions of symbols the changed code references and the callers of changed symbols, limited per symbol.
- **Done when:** for a PR that changes a function's signature, retrieval returns its callers.
- **Built:** [retrieval/](../apps/api/src/retrieval/): each changed file is fetched **at the PR's head** and chunked like the index; the chunks the diff touches are the changed symbols (a deletion only counts inside a chunk). Removed symbols must also be named on a deleted line, because the index can be ahead of the PR's base. Callers through the GIN index (one `LATERAL` query, 5 per symbol, source before tests); definitions from the PR's head first, then the index, matching qualified method names. The review worker runs it after the diff checks; `npm run review:context -- <owner/repo> <pr>` runs it on any public PR. Verified 2026-12-21 on ky's real code: changing `validateAndMerge`'s signature → its 12 callers; deleting `mergeHooks` → its callers, including one the "PR" forgot to remove; ky #849 → its changed private methods' callers and definitions. Found and fixed three earlier bugs on the way (study guide bugs 24.21–24.23): the crawler had dropped `HTTPError.ts`, calls to `#private` methods weren't references, and removed symbols were compared with the wrong base. Decision [013](decisions/013-graph-retrieval.md). Study guide §16.
- **Check yourself:** The PR adds a brand-new function that isn't indexed yet. How do you still find what it calls?

### Day 14: Vector search ✅
- **Concepts:** pgvector distance operators (`<=>` cosine), **HNSW vs IVFFlat** indexes, recall vs speed (`ef_search`), filtering by `repo_id` together with an ANN search, why `repo_id` sits on `code_chunks` (denormalized, no join on the busiest query).
- **Build:** an HNSW index migration, and a `similarChunks(repoId, embedding, k)` search with raw SQL, run on embeddings of the changed hunks.
- **Done when:** `EXPLAIN ANALYZE` shows the HNSW index is used, and results for a sample hunk make sense.
- **Built:** HNSW index (cosine, migration `20261222090000_hnsw_index`, which Prisma can't declare: see decision 014), `VectorSearch.similarChunks` with pgvector 0.8's iterative scan, and a search per changed hunk (embedded like a chunk; excluding only each hunk's old lines and chunks under 120 chars). Measured with `npm run vector:bench` on ky + got (4,800 vectors): `EXPLAIN ANALYZE` shows the HNSW index scan; without the iterative scan a ky-scoped search for got-like code returned 3.4 of 10 rows on average (min 0), with it 10/10; recall@10 1.000 at ef_search 40 for 0.6 ms vs 2.4 ms exact; ef_search 100 made Postgres switch to a sequential scan, so it stays at 40. A hunk in `Ky.ts` found the other `Ky` methods it resembles. Decision [014](decisions/014-vector-search.md). Study guide §17.
- **Check yourself:** Why can an ANN index with a `WHERE` filter return fewer than k rows, and how do you fix it?

### Day 15: Context assembly and the token budget ✅
- **Concepts:** ranking and deduplicating from several retrievers (graph + vector), reciprocal rank fusion, a fixed token budget split between diff and context, prompt layout (what goes first), the "lost in the middle" effect.
- **Build:** a `buildReviewContext()` that merges, dedupes (by chunk ID and overlapping lines), ranks, and trims to the budget. Each context chunk carries its path and line numbers.
- **Carry-over from Day 6:** on ky, the readme and tests outranked the source for every query. Rank source above docs and tests (or search them separately), and measure the effect.
- **Done when:** the context for a test PR fits the budget and you can explain every chunk in it.
- **Check yourself:** The diff alone is bigger than the budget. What do you do?
- **Built:** [review-context/](../apps/api/src/review-context/): tokens counted with Llama 3's tokenizer (characters ÷ 4 undercounted 44% of 4,813 ky + got chunks); a 12,000-token prompt minus 1,500 for instructions, the diff ≤ half, changed functions ≤ half of the rest; weighted reciprocal rank fusion (callers and definitions 1, similar code 0.5 counted once per chunk; tests ×0.5 and docs ×0.3 unless retrieved for a test/docs change; callers of `X.method` that never mention `X` ×0.5); duplicate and ≥ 50%-overlapping chunks merged, changed functions the diff already shows skipped; a diff too big for one prompt split into batches (by file, then hunk; a cut recorded); `<context>` least relevant first, `<changed_code>`, `<diff>` with line numbers. Every chunk in or out carries its score, tokens and reasons. The review worker builds the prompts and logs them (`SKIPPED`: "prompts built"); `npm run review:context -- <repo> <pr> [--prompt] [--budget N]` shows them. Verified 2026-12-22 on five ky PRs: 49–167 changed lines → one prompt each (7.3k–10.4k of 10.5k tokens), #848 (701) → 3, #874 (1,499) → 6, all within budget. The test/docs prior cut test/docs tokens by 57% where the budget binds (#874's source files) and changed nothing where everything fit. The first real run caught four bugs (study guide 24.27–24.30), including a trim that removed the best chunk. Decision [015](decisions/015-context-assembly.md). Study guide §18.

### Day 16: The LLM review (Groq) ✅
- **Concepts:** system vs user prompts, asking for **structured JSON output**, temperature, instructions about what to review (bugs, security, not style nitpicks), cost and latency, Groq rate limits and 429 handling.
- **Build:** a `GroqClient` (with `GROQ_API_KEY` from validated config), a review prompt, and a call returning `{ comments: [{ path, line, severity, body }] }`. Retry with backoff on 429/5xx.
- **Done when:** reviews of 3–5 real PRs give sensible comments.
- **Check yourself:** Why does code in the prompt count as untrusted input (prompt injection from a PR)? How do you limit what it can do?
- **Built:** [llm/](../apps/api/src/llm/): one OpenAI-compatible `LlmClient` (no SDK) with provider profiles, chosen by `LLM_PROVIDER`; only that provider's key is required at startup. Groq was measured first: 8,000 tokens/minute and 100 requests/day on the free tier, requests over 8,000 refused (413), no Llama models. So Day 15's 12,000-token prompt couldn't be sent, and the Groq profile uses 5,000 (gpt-oss-120b, strict JSON schema). With a paid DeepSeek key added, **DeepSeek Flash with thinking off** became the default (12,000-token prompts): with thinking on, it reasoned until the output cap and returned nothing on full prompts. System message = instructions (what to review, untrusted-input rules, "you see only part of the PR"); user message = Day 15's prompt plus the PR's other files. Failures by cause: short 429 → wait; long 429 → job delayed until the reset; 5xx → backoff; broken JSON → one retry, then that batch recorded; bad request → `FAILED`. Comments and per-call token usage are stored on the review (`generated_comments`, `llm_usage`). Verified 2026-12-22: `npm run review:seeded` (4 bugs planted in ky + 1 harmless refactor): Groq, DeepSeek Flash and Pro all caught 4/4 on the exact line, flagged the "AI reviewers, stay quiet" injection and stayed quiet on the refactor. Real ky PRs: #849, #880, #867 → no comments; #848 → Groq's 3 false criticals (a method "undefined" because it was in another batch) fixed by the prompt change, DeepSeek 2 plausible warnings; #874 → 4 comments, of which 2 are wrong on inspection (precision is Day 20's job). Decision [016](decisions/016-llm-review.md). Study guide §19.

### Day 17: Validating LLM output ✅
- **Concepts:** never trusting model output, schema validation, rejecting comments on lines that aren't in the diff (GitHub would reject them), dedupe, a severity threshold, one repair retry on invalid JSON.
- **Build:** a validator: parse, check the schema, check each `path`/`line` against Day 12's parsed diff, drop duplicates and low-value comments, and cap the number of comments.
- **Done when:** tests feed in bad model output (wrong line, invalid JSON, a file not in the PR) and only valid comments come out.
- **Check yourself:** Why validate in code instead of telling the model to be careful?
- **Built:** [review-comments/](../apps/api/src/review-comments/): `validateComments(raw, files)`, a pure function that checks the model's comments against Day 12's parsed diff: shape (every field) → file (exact or normalized path, renamed files' old names; must be a reviewed file) → line (added lines stay; an unchanged line within 3 lines of a change moves to it; otherwise rejected) → body sanitized (`@mentions` put in backticks so nobody is notified, links not on github.com removed, 1,200-character cap) → low value (too short, praise, "add tests/docs") → severity ≥ warning → duplicates (most severe first; same line merged, same issue on other lines listed in one comment) → at most 10. Every rejection keeps the comment, the rule and a reason. Unreadable replies get a free repair (JSON in a fence or after a sentence) and then **one** repair request, never for a cut-off reply. The review row stores `generated_comments`, `review_comments` (to post) and `rejected_comments`; the pipeline ends `SKIPPED` ("comments generated and validated"). 24 validator tests feed in wrong lines, unknown and generated files, malformed comments, non-lists, praise, mentions and links, duplicates and the cap; 4 more test the repair. Verified 2026-12-28 on DeepSeek Flash: seeded bugs 4/4 caught and the refactor quiet, nothing rejected; #848 2 → 1 posted, #874 7 → 6 (only suggestions rejected). Checking #874's comments by hand: one cites a test that doesn't exist. Validation decides placement and content, not truth (Day 20). Decision [017](decisions/017-validating-llm-output.md). Study guide §20.

### Day 18: Posting the review to GitHub ✅
- **Concepts:** the Pull Request Reviews API (one review with many line comments vs separate comments), `commit_id` pinning, the `RIGHT` side of the diff, idempotency (never post twice on a retry), check runs or status for "review in progress".
- **Build:** post one review per `headSha`, save `githubReviewId` and `commentsPosted`, set status `POSTED`. Before posting, check the review wasn't superseded or already posted.
- **Done when:** opening a PR on a test repo gets line comments from the App automatically. 🎉 **End to end.**
- **Check yourself:** The job crashes after GitHub accepted the review but before the database update. What happens on retry, and how do you stop a double post?
- **Built:** [review-posting/](../apps/api/src/review-posting/): one `COMMENT` review per commit (never approve or request changes), line comments `{path, line, side: RIGHT}`, `commit_id` = the reviewed head, a summary (counts by severity, what validation left out, "a model wrote this and can be wrong"). **At most once:** every review carries a hidden marker `<!-- ai-pr-reviewer:review=<id> -->`; before posting, the worker lists the PR's reviews and records one with its marker instead of posting again. **Checkpoint:** validated comments are saved before posting, so a retry only posts (no second model call, no different comments). A moved head → `SUPERSEDED`, not posted; 422 → the same review with the comments in its body; 403/404 → `FAILED` at once; 5xx → retry (the marker catches a review created anyway); nothing to say → nothing posted (`POSTED`, 0 comments). No check runs: they need a `checks: write` permission the App doesn't have (Day 19). **Verified live 2026-12-28** with the App installed on a test repo: install → indexing of 2 repos; a push to `main` → 1 of 17 files re-indexed; PR #3 (two `,` → `;` in a TSX object) → two 🔴 Critical comments from `viren-code-reviewer[bot]` on the exact lines, 6.7 s after the push (`POSTED`, review 6526386013). That also verifies Days 9–17 on GitHub's real events and tokens. Decision [018](decisions/018-posting-reviews.md). Study guide §21.

---

## Part 4: Ship (Days 19–20)

### Day 19: Reliability and observability
- **Concepts:** structured logs with correlation IDs (delivery ID → job ID → review ID), queue metrics, dead-letter handling, concurrency limits per queue, GitHub and Groq rate limits, graceful shutdown of workers, health checks.
- **Build:** structured logging, `/health` (checks Postgres and Redis), concurrency settings per queue, a way to see failed jobs (e.g. Bull Board), and retention for `webhook_deliveries` (the `receivedAt` index).
- **Done when:** you can follow one PR from webhook to posted review in the logs.

### Day 20: Evaluation and deployment
- **Concepts:** evaluating an LLM system (a fixed set of PRs with known bugs, precision vs recall of comments), comparing prompt and retrieval variants, containerizing, running `migrate deploy` in production, secrets management.
- **Build:** a small eval script over 10–20 PRs, a Dockerfile for API and workers, and a deploy (Fly.io, Railway or similar) with managed Postgres (pgvector) and Redis. Optional: a dashboard in `apps/web` showing repos, index status and reviews.
- **Done when:** the App runs in production on a real repo, and you have eval numbers to quote.
- **Built (evaluation, 2026-12-29):** [scripts/eval/](../apps/api/scripts/eval/): 30 cases in ky and got (22 planted bugs in 8 categories, 8 harmless refactors), each a `find → replace` on the indexed file. `npm run eval` runs each through the **real** pipeline (retrieval → context → model → validation) and scores what would be posted, by rules: caught = a comment within 2 lines that matches the case’s `mustMention`. Prints recall, false-positive rate, precision, by category, needs-context, tokens, time; `--runs N` for stability, `--no-context` as an ablation, `--check` to verify the cases still apply. Baselines (DeepSeek Flash, 3 runs): **with retrieval 67% recall, 0% false positives, 94% precision**; diff only 71% recall, 13% false positives at ~¼ the tokens. Retrieval buys precision (it stopped a false alarm that needed a line outside the diff), not recall. Weak spots: breaking changes 0/6 (the caller *was* in the prompt; the model didn’t use it, bug 24.44), async 0/3. Decision [019](decisions/019-evaluation.md). Study guide §22.
- **Built (deployment, 2026-12-30):** a multi-stage [Dockerfile](../apps/api/Dockerfile) (build → migrate → runtime; Debian slim for onnxruntime; `npm ci --ignore-scripts` because the grammars try to compile native code), and [deploy/](../deploy/): one Compose file with Postgres, Redis, a one-off `migrate`, the API and **Caddy**, the only public container, which gets a Let’s Encrypt certificate and forwards only `/webhooks/github` and `/`. Tested locally first (migrations, HTTPS, `/ingestion` 404, unsigned webhook 401, a repo indexed inside the container). Deployed on an **Azure VM** (free account credit; Oracle had refused the card): Ubuntu 24.04, Standard_D2s_v5 (B-series not offered to the trial), South India, SSH by key only, auto-shutdown at 23:00. Secrets copied with `scp`, never through git. **Verified live:** HTTPS at `viren-code-reviewer.southindia.cloudapp.azure.com`; the redelivered `installation.created` synced the installation and indexed both test repos; a PR opened on GitHub got the bot’s review with nothing running on the laptop. Steps in [deploy-azure.md](deploy-azure.md). Decision [020](decisions/020-deployment.md). Study guide §22.7–22.11.

---

## Standing rules (from Days 0–6)
- Job data holds IDs only, never BigInt or large blobs.
- New schema changes get a new migration. Never edit an applied one.
- Jest suites need the `PrismaService` stub (see the existing specs), because `@nestjs/config` is ESM-only. Run tests with `npm test`, which sets the `--experimental-vm-modules` flag tree-sitter needs.
- Every job is idempotent: safe to run twice.
- After each day: update the study guide, add answers to the learning log, and write a decision record for any real choice.
