# 011: Incremental re-indexing (content hashes, a lease, and reused embeddings)

## Context

A push to a repo's default branch makes its index stale. Re-indexing the whole repo on
every push wastes most of the work: a typical push changes a few files, and embedding is
the expensive step (about a minute for ky's 1,400 chunks on a laptop CPU).

Pushes also arrive the way every webhook does: late, twice, out of order, and sometimes
while the previous push is still being indexed. Decision 005 left a race open: a second
ingest of the same repo while the first one's flow is still running could let the old
flow mark the repo `COMPLETED` on top of the new run.

## Decision

**1. A push only asks for a re-index; it doesn't say what changed.** `push` events on the
default branch queue the same ingest job as everything else. Pushes to other branches,
tags, branch deletions and already-indexed commits are ignored.

**2. The ingest job compares content, not history.** It shallow-clones the branch's
**newest** commit (not the push's `after`), crawls it, and compares each file's content
hash with `source_files` (`planFileSync`):

| In the clone | In the database | Action |
|---|---|---|
| same path, same hash | yes | untouched (keeps its chunks and embeddings) |
| same path, new hash | yes | updated in place (same id), re-chunked |
| new path | no | inserted, chunked |
| missing | yes | deleted (chunks cascade) |

Only added and changed files go into the indexing flow. If none did, the run ends without
a flow. A rename is a delete plus an add, since every chunk's embedded header names its path.
`POST /ingestion` asks for a **full** run instead, re-chunking every file (for when the
chunker itself changed).

**3. Chunks keep their embeddings when their text is unchanged.** `chunk-files` inserts
the new chunks, copies `embedding` from any old chunk of the same files with the same
`content_hash` (one `UPDATE … FROM` in SQL), then deletes the old chunks, all in one
transaction. `embed-chunks` already embeds only `NULL` vectors. Editing one function
re-embeds that function.

**4. One indexing run per repo, using a lease in the repositories row.** The ingest
job starts by **claiming** the repo: one `UPDATE` that sets `index_run_id` to its run id
if the repo is free (or already its own, for a retry, or held by a lease older than an
hour). If another run holds it, the same statement sets `reindex_requested` instead, and
the job ends. When the holder ends (`finalize-index`, the ingest job with no changes, or
a final failure) it **releases** the lease, and if `reindex_requested` is set, queues
exactly one more run. Any number of pushes during a run become one follow-up run.

The run id is `<ingest job id>@<job timestamp>`, carried in every flow job, so only the run
that holds the lease can release it or set the repo's status.

## Alternatives considered

- **Diff the commits** (`indexed_commit_sha..after`, via the compare API or `git diff`):
  fetches only changed files, so it's cheaper for huge repos. But it needs the old commit
  to exist (a force-push can remove it), the compare API caps out at 300 files, and a
  missed webhook means a gap in the diffs. Each of those needs a fallback to a full
  comparison anyway. Content hashes need no history: the same reasoning as decision 010.
- **Re-index everything on every push, made cheap by embedding reuse:** simpler, but it
  still re-chunks every file and rewrites every row on each push.
- **BullMQ job IDs or deduplication per repo:** BullMQ ignores an add whose id or
  deduplication key is still held, including while that job is **active**. A push during
  the run would then be dropped, not deferred, leaving the repo stale until the next push.
  It also covers only the ingest job, not the flow behind it, which is where the decision
  005 race was. (BullMQ's per-group concurrency would do this, but it's a Pro feature.)
- **A Redis lock (`SET NX PX`):** works, but the repo's status lives in Postgres, and
  claiming, releasing and the "run again" flag must change together with it. One row
  update does that atomically.
- **Fetch only the changed files from the API instead of cloning:** saves the clone, but
  the crawl needs the whole tree to compare against. Deferred until clones are slow.

## Consequences

- Verified on ky (2026-12-21): with one file changed, one added and one removed, it
  re-chunked 2 files, reused 77 embeddings and embedded 33 new chunks. A full re-index with
  every vector present embedded 0 in 4 seconds. Two requests during a run became one rerun.
- Every push still clones and hashes the whole repo. Fine for normal repos; a very large
  monorepo would want the compare API (with a fallback to this).
- A "full" request that arrives during a run is merged into an **incremental** rerun.
  Re-submit it afterwards if the chunker changed.
- A crashed worker whose jobs vanished (e.g. Redis was wiped) leaves its lease until it
  expires after an hour. Until then pushes only set `reindex_requested`, and the next
  request after the hour runs.
- Closes the decision 005 race: an old run's `finalize-index` can no longer mark a repo
  `COMPLETED`, because it doesn't hold the lease.
