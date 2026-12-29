# 005: Chunking and embedding as a BullMQ flow

## Context

After Day 3 the ingest job saved files but nothing chunked or embedded them. Chunking is
CPU-bound JavaScript, embedding is CPU-heavy model inference, and a big repo has thousands
of files. We need: work split into retryable pieces, embedding scalable separately from
chunking, and the repo marked `COMPLETED` only when *everything* is done.

## Decision

The ingest job saves files (getting their IDs back with `createManyAndReturn`), then adds
one **flow** (a tree of jobs where children finish before their parent runs):

```
finalize-index                (queue: indexing)    marks the repo COMPLETED at commitSha
├─ embed-chunks [batch 1]     (queue: embedding)   embeds the batch's chunks
│   └─ chunk-files [batch 1]  (queue: indexing)    chunks the batch's files
├─ embed-chunks [batch 2]
│   └─ chunk-files [batch 2]
└─ …
```

- **Batches** are ≤ 50 files and ≤ 1 MB of source (`batchFileIds`), so one job is seconds
  of work: a retry redoes little, and progress is visible per batch.
- **Job data is IDs only** (`repositoryId`, `fileIds`, `commitSha`). Workers read current
  rows from Postgres.
- **Idempotent jobs.** `chunk-files` deletes and re-inserts its files' chunks in one
  transaction. `embed-chunks` only embeds chunks with `embedding IS NULL` and saves each
  mini-batch as it goes, so a retry resumes where it stopped.
- **Failure.** Children have 3 attempts with exponential backoff and
  `failParentOnFailure: true`, so a batch that fails for good fails its parent chain instead
  of leaving `finalize-index` waiting forever. A failed parent never runs, so the child itself
  marks the repo `FAILED` on its final attempt (`recordIndexFailure`).
- **Two queues.** `indexing` (concurrency 2) and `embedding` (concurrency 1: one model call
  already uses every core). More throughput = more worker processes.
- `indexedCommitSha` is set by `finalize-index`, not by the ingest job: a commit counts as
  indexed only once its chunks are searchable.
- The ingest job adds the flow as its last fallible step, so a retry of the ingest job
  can't start a second flow.

## Alternatives considered

- **Do everything inside the ingest job.** Simplest, but one failure at file 4,000 retries
  all 4,000; one long job blocks a worker for minutes; no separate scaling for embedding.
- **The ingest job enqueues independent jobs, and something polls for completion.** Works,
  but "are all N jobs done?" becomes our own bookkeeping (a counter row, races on it).
  Flows are BullMQ's built-in version of that, stored atomically in Redis.
- **One flow level (finalize ← chunk jobs that also embed).** Fewer jobs, but chunking and
  embedding couldn't be scaled or retried separately.
- **Flat children (finalize ← all chunk jobs + all embed jobs).** Embed jobs would need to
  wait for "their" chunk job some other way. Nesting expresses that dependency directly.

## Consequences

- A repo stays `INDEXING` from the ingest job until `finalize-index` runs.
- Re-ingesting a repo while its flow is still running can race: the new ingest deletes the
  files, the old flow's jobs find nothing (safe), but the old `finalize-index` could still
  mark the repo `COMPLETED`. **Closed on Day 11** by a per-repo lease (decision 011): only
  the run holding it can mark the repo indexed.
- `getChildrenValues()` only returns direct children's results, so finalize sums
  `embedded` from embed jobs and counts files and chunks from the database.
- Removed completed jobs (`removeOnComplete`) don't break the parent: BullMQ stores the
  child's result on the parent when the child completes.
