# 014: Vector search: an HNSW index, scoped per repo with an iterative scan

## Context

Day 6's search compared the query with every chunk of a repo (a sequential scan). That's
fine for one small repo but grows linearly with the index, and every review will now
run up to 20 searches (one per changed hunk). pgvector offers two approximate
nearest-neighbour (ANN) indexes, HNSW and IVFFlat.

Every search is scoped: `WHERE repo_id = …`, minus the code the PR changes. An ANN index
doesn't know about the `WHERE`. It returns its best candidates from the whole table, and
the filter is applied after.

## Decision

- **HNSW** on `code_chunks.embedding` with `vector_cosine_ops` (m 16, ef_construction 64,
  pgvector's defaults), in migration `20261222090000_hnsw_index`.
- **`hnsw.iterative_scan = relaxed_order`** (pgvector ≥ 0.8; we run 0.8.2), set with
  `SET LOCAL` per query: the scan keeps going until `LIMIT` rows pass the filter. The
  results may be slightly out of order, so an outer query sorts them again.
- **`hnsw.ef_search = 40`** (the default).
- **Each changed hunk is the query**: its new side, under the same `file:` / `symbol:`
  header as indexed chunks (git's section heading as the symbol), embedded as a passage
  (no search instruction: code is compared with code). Up to 20 hunks, biggest change
  first, 3 neighbours each.
- **What's excluded:** the index's copy of the *old side of each hunk* (and all of a
  deleted file), not whole changed files, so the other methods of the class being edited
  stay findable. Also excluded: chunks under 120 characters.

## Measurements (ky 1,407 + got 3,406 chunks, `npm run vector:bench`)

| | Result |
|---|---|
| got-like queries scoped to ky, k=10, plain HNSW scan | **avg 3.4 rows, min 0** |
| the same with `iterative_scan` | 10 rows, every time |
| recall@10 vs exact search, ef_search 10 / 40 | 1.000 / 1.000 |
| time per query: exact / HNSW ef 40 | 2.4 ms / 0.6 ms |
| plan with ef_search 40 / 100 | HNSW index scan / **sequential scan** |

## Alternatives considered

- **IVFFlat:** smaller and faster to build, but its lists are k-means clusters of the rows
  present when it's built (pgvector advises creating it only once the data is there), so
  it degrades as repos are added later unless rebuilt.
  HNSW can be built on an empty table and stays good as rows arrive.
- **A bigger `ef_search` (100) for recall:** measured recall was already 1.000 at 40,
  and at 100 Postgres judged the index too expensive and switched to a sequential scan.
  Revisit on a much bigger index.
- **A partial index per repo, or partitioning by repo:** solves the filter problem
  exactly, but needs DDL per installed repo. Iterative scan is one setting.
- **Exclude whole changed files:** simpler, but then a hunk in `Ky.ts` could never find
  other `Ky.ts` methods. Those were its best matches once allowed.
- **Keep tiny chunks:** on ky, 4-line type aliases (`KyResponse`, `KyRequest`) were the top
  match for every source hunk. Short texts embed close to everything ("hubs").

## Consequences

- **Prisma can't declare an HNSW index** ("Unknown index type: Hnsw"), so `prisma migrate
  diff` shows `DROP INDEX "code_chunks_embedding_hnsw_idx"`, and `prisma migrate dev`
  would generate that line in its next migration. Create migrations with
  `--create-only` and delete it. A comment on the `embedding` column says so.
- On small tables Postgres may still choose a sequential scan. That's correct (it is
  cheaper there), and results are then exact.
- Natural-language search (`npm run search`) uses the same code; docs and tests still
  outrank source for questions (the Day 6 finding, carried to Day 15).
- The similarity scale is compressed: almost everything scores 0.8–0.97 with bge-small. Rank
  by order, not by a fixed threshold.
