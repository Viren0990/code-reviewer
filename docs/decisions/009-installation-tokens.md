# 009: Installation tokens

## Context

The App JWT (decision 007) only identifies the App. Reading a repo, cloning it, or posting a
review needs an **installation token**: `POST /app/installations/{id}/access_tokens`,
authenticated with the JWT, returns a token valid for one hour that acts on the repos of
that installation. Until Day 9 every clone was anonymous, so private repos couldn't be indexed.

## Decision

**`GithubAppAuth.getInstallationToken(id)`**, backed by `InstallationTokenCache`:

- one token per installation, shared by every job in the process
- renewed **5 minutes before** expiry, so a token never runs out mid-clone
- concurrent callers share one in-flight request
- failures are never cached; `invalidateInstallationToken` drops a token when the
  installation is deleted or suspended

**Errors are classified.** 404 → `InstallationUnavailableError('deleted')`, 403 →
`'suspended'`, both permanent. A 403 *with* `x-ratelimit-remaining: 0` (or a 429) is a rate
limit, which is temporary, and is checked first. The ingestion job turns a permanent error
into BullMQ's **`UnrecoverableError`**: failed at once, no retries, repo marked `FAILED`.

**Clones use the token through `onAuth`** (`x-access-token` / token), never in the URL, so
the token can't appear in a log line, an error message or `index_error`. Repos without an
installation are still cloned anonymously; a *private* repo without one fails at once.

`GithubPublicClient` became **`GithubClient`**: the same calls, plus an optional token, and
the installation endpoints Day 10 needs.

**Still hand-written, not `@octokit/auth-app`** (decision 007 said to revisit this here).
The cache is ~60 lines with tests; the library would also bring its own HTTP client and
retry rules next to ours. Worth adopting if we start needing more of Octokit (pagination
helpers, GraphQL, retries).

## Alternatives considered

- **A new token per use:** simplest, but each costs an API call against the App's rate
  limit, and a burst of jobs would make dozens of identical requests.
- **Store tokens in Postgres or Redis:** shares tokens across worker processes. But a
  token is a live credential: storing it widens what a database or Redis leak exposes,
  for a saving of one API call per process per hour. Per-process memory is enough.
- **Scope each token** to one repo and `contents: read` (the API allows `repository_ids`
  and `permissions` in the request): least privilege per job, but a cache entry per
  (installation, scope), and the PR review needs write access anyway. Revisit if the App
  ever gets broader permissions.
- **Retry everything:** a deleted installation would be retried 3 times with backoff,
  delaying the `FAILED` status and wasting API calls for a result that can't change.

## Consequences

- Private repos of an installation can be ingested, by URL with `installationId` too.
- `recordIndexFailure` treats `UnrecoverableError` as final, and uses `updateMany` so a
  repo deleted mid-flight (Day 10) is not an error. `index_error` now keeps only the last
  line of an error message (Prisma's messages include a local file path).
- Each worker process holds its own token cache: N processes make up to N token requests
  per installation per hour, which is well within limits.
