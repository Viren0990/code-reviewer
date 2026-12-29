# 010: Keeping installations in sync (reconcile, don't replay)

## Context

Installing the App, changing which repos it can access, suspending or uninstalling it
each send a webhook: `installation` (created, deleted, suspend, unsuspend,
new_permissions_accepted), `installation_repositories` (added, removed) and
`installation_target` (account renamed). The database must follow: an `installations` row,
a `repositories` row per accessible repo, indexing for new repos, and cleanup for removed ones.

Webhooks can't be trusted to arrive **once** (Day 8 dedupes, but a handler can still run
twice on retry), **in order**, or **promptly** (a retried "repos added" can land after
"uninstalled").

## Decision

**Every installation event triggers the same `InstallationsService.sync(installationId)`**,
which ignores what the event says changed and asks GitHub for the current state:

1. `GET /app/installations/{id}` (App JWT). **404** → delete our installation row; the
   foreign keys cascade to its repositories, files, chunks and reviews. Drop its token.
2. Otherwise upsert the installation with its **current** account login, type and
   `suspended_at`.
3. **Suspended** → stop there: repos are kept, nothing is indexed, the token is dropped.
   The unsuspend event will sync again.
4. List every accessible repo (`GET /installation/repositories`, all pages, installation
   token), then:
   - **new repo** → `create` the row (not upsert: of two racing syncs, the unique index lets
     only one create succeed, and only that one queues ingestion), then queue ingestion. If
     queuing fails, delete the row again (the same compensating action as Day 8)
   - **known repo** → refresh name, owner, default branch, visibility, and link it to this
     installation. No re-index: a repo ingested by URL earlier keeps its index
   - **our repos of this installation that GitHub no longer lists** → delete (cascade)

The webhook worker routes `installation`, `installation_repositories` and
`installation_target` to `sync`. Because `sync` converges on GitHub's state, it is
idempotent and order-independent: running it twice, or after a later event, gives the same
database.

## Alternatives considered

- **Replay each event** (`added` → insert these repos, `removed` → delete those): the usual
  first design, and cheaper in API calls. But a late `added` after `deleted` would
  resurrect an uninstalled installation, a late `removed` after a re-add would delete a
  repo the App can access, and every action needs its own handler and tests. Order
  problems would need sequence tracking that GitHub's events don't provide.
- **Trust the repo list in the payload** (`repositories`, `repositories_added`): no extra
  call, but it's a snapshot of the past, it lacks `default_branch`, and it's the same
  ordering problem. GitHub's API is the source of truth (the Day 2 trust-boundary principle).
- **A periodic full sync** (a cron over all installations) instead of event-driven: catches
  missed webhooks, but is slow to react. Worth adding *on top* later (Day 19), and `sync`
  is already the function it would call.
- **Re-index known repos on every sync:** guarantees freshness but re-embeds whole repos on
  every permissions change. Pushes keep repos fresh (Day 11).

## Consequences

- Each event costs 1 + (repos / 100) API calls, plus a token request at most once per hour.
  Fine at this scale; an account with thousands of repos and frequent changes might want
  to debounce syncs per installation.
- Installing on **all repositories** of a large account queues them all for indexing at
  once. There's no cap yet.
- Two syncs of the same installation can still run at once (webhook concurrency 5). They
  converge on the same state, and the create-race rule prevents double ingestion.
- Indexing a repo that gets removed mid-flight is safe: jobs find nothing, and status
  updates use `updateMany` (decision 009).
- The account type `Enterprise` is stored as `ORGANIZATION`.
