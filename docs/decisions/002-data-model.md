# 002: Data model for the GitHub App

## Context

Day 1 stored one `UserRepository` row per submitted URL, with files and chunks
hanging off it. The product is now a GitHub App: a user installs it, picks
repos, and we index those repos and review their pull requests in response to
webhooks. So we need to model installations, repositories, indexed files and
chunks, PR reviews, and webhook deliveries. The model has to survive GitHub's
realities: IDs are 64-bit, repos get renamed and transferred, and webhooks get
delivered more than once.

## Decision

**Keys and identity**

- Every table uses a surrogate `id` (UUID v7, `@db.Uuid`). v7 is time-ordered,
  so new rows land at the end of the primary-key index instead of at random
  pages like v4.
- GitHub's IDs (`githubInstallationId`, `githubRepoId`, `githubReviewId`) are
  stored as `BigInt` columns, `@unique` where they identify a row. They're
  lookup keys, not primary keys.
- `fullName` is a plain column, never a key, because repos get renamed and
  transferred. Ingestion upserts by `githubRepoId` and refreshes `fullName`.
- BigInt never crosses a JSON boundary: convert to string at the edges, and
  job data carries only our UUID (`{ repositoryId }`).

**Conventions**

- Timestamps are `Timestamptz(3)`, so there are no timezone-offset bugs.
- Tables and columns are snake_case via `@@map`/`@map`, so raw SQL (needed for
  pgvector) reads naturally.
- Statuses are Postgres enums (`index_status`, `review_status`, …).

**Relationships and constraints**

- `Repository.installationId` is a nullable FK, so the dev endpoint can index
  public repos without an installation. It is indexed explicitly because
  Postgres doesn't index foreign keys on its own, and one installation can
  have thousands of repos.
- `SourceFile` has `@@unique([repoId, filePath])`. Because `repoId` is the
  leftmost column, that index also serves `WHERE repo_id = ?`, so no separate
  `repoId` index is needed.
- `CodeChunk` carries a denormalized `repoId`, so vector search can filter by
  repo without joining through `source_files`. A composite FK
  `(fileId, repoId) → source_files(id, repoId)` (backed by
  `@@unique([id, repoId])` on `SourceFile`) makes the database guarantee that
  a chunk's `repoId` equals its file's.
- `CodeChunk` is indexed on `fileId` (for cascade deletes and per-file lookups)
  and `(repoId, symbolName)` (for symbol lookups within a repo).
- `PullRequestReview` has `@@unique([repoId, prNumber, headSha])`, so each
  commit of a PR is reviewed at most once.
- `WebhookDelivery.deliveryId` is `@unique`, so the database rejects a
  duplicate delivery atomically. `receivedAt` is indexed for time-based
  queries and pruning.

## Alternatives considered

- **GitHub's ID as the primary key.** This ties every FK in our schema to an
  external system's ID scheme, and makes BigInt the type of every join column.
- **URL / `fullName` as the key (the Day 1 design).** It breaks on rename or
  transfer: the same repo becomes a new row, and a different repo can take
  over the old name.
- **`Int` for GitHub IDs.** Postgres `integer` tops out at about 2.1 billion,
  and GitHub IDs are already past it.
- **No `repoId` on `CodeChunk`.** This is fully normalized, but every vector
  search would need a join to filter by repo.
- **Deduplicating webhooks in application code** (`findUnique`, then insert).
  This is racy: two concurrent deliveries can both see "not found". Only a
  unique constraint makes check-and-insert atomic.

## Consequences

- The migration dropped `UserRepository`, `SourceFile` and `CodeChunk` and
  recreated them. That was fine for dev data. Against production it would have
  to be hand-edited (Prisma can't detect renames) and done as
  expand → backfill → switch → verify → contract.
- Any code that serializes a `Repository`/`Installation` must convert BigInt
  fields to strings first, or `JSON.stringify` throws.
- Whoever writes chunks must set `repoId` to the file's `repoId`. A mismatch
  is rejected with P2003; `prisma/smoke-test.ts` checks this.
- Webhook handlers must treat P2002 on `deliveryId` as "already processed",
  not as an error.
- `embedding` is `Unsupported("vector(384)")`, so writing and querying vectors
  needs raw SQL.
