# 012: Starting a review: one per head commit, checked against GitHub when it runs

## Context

`pull_request` webhooks tell us a PR was opened, got new commits (`synchronize`), was
reopened or was marked ready for review. A review must be done once per version of
the code, not once per event. A push to the PR makes an earlier review of it pointless,
and a draft shouldn't be reviewed at all. The table `pull_request_reviews` already exists
with a unique `(repo_id, pr_number, head_sha)`.

Then the diff: GitHub's "list pull request files" returns each changed file with its
status, line counts and `patch` (the unified-diff hunks). Later days need to know which
lines changed (Day 13) and which lines a comment may be placed on (Day 17).

## Decision

**A review is identified by its head commit.** The webhook handler only records "this
commit of this PR wants reviewing": `create` a review row (P2002 means it exists already,
so the event is ignored) and queue a `review-pr` job. A review skipped as `draft` or
`closed` is re-queued by `ready_for_review` or `reopened` for the same commit.

**The worker decides from GitHub's current state, not the event's** (as in decision 010):
1. Claim the review (`QUEUED`/`IN_PROGRESS` → `IN_PROGRESS`; anything else means it was
   superseded or finished, so the job stops).
2. `GET /pulls/{n}` with the installation token. Head has moved on → `SUPERSEDED`. Closed →
   `SKIPPED (closed)`. Draft → `SKIPPED (draft)`.
3. This commit is the head, so every other `QUEUED`/`IN_PROGRESS` review of the PR is
   marked `SUPERSEDED`.
4. Fetch the files (all pages), parse each patch, and classify each file: removed,
   generated (lockfiles, `dist/`, snapshots, minified, generated protobuf code), unchanged
   (pure rename), no patch (binary or too large), unparseable, or reviewed.
5. Skip with a reason if nothing is left to review, or if more than 50 files or 1,500
   changed lines would be reviewed.

Every status write after the claim is conditional on `IN_PROGRESS`, so a review that a
newer one superseded mid-run stays `SUPERSEDED`. For now the pipeline ends after step 5
with `SKIPPED` and the reason "diff parsed; generating reviews arrives on Day 16". Days
13–18 replace that step.

**The parser checks what it reads.** `parsePatch` follows the hunk headers' counts and
rejects a hunk whose lines don't add up, so a truncated patch is marked unparseable
instead of producing wrong line numbers. `\ No newline at end of file` marks the line
above it and doesn't count as a line.

## Alternatives considered

- **Supersede in the webhook handler** ("a new event for this PR → mark the others
  superseded"): a late `synchronize` for an older commit would supersede the review of
  the newer one. Only GitHub knows which commit is the head now.
- **Key reviews by PR number only:** a push during a review would overwrite its row, and
  there'd be no record of which commit a posted review was about.
- **Fetch the whole diff (`Accept: application/vnd.github.diff`) and parse `diff --git`
  headers:** one request, but GitHub won't serve it above a size limit, and the files API
  already gives renames, statuses and counts as data. We parse only the hunks.
- **Skip drafts in the handler without a row:** then `ready_for_review` for that commit
  would have nothing to re-queue, and there'd be no visible "skipped: draft".
- **Leave the review `IN_PROGRESS` until Day 16 exists:** would look stuck. `SKIPPED`
  with an honest reason is a final state.

## Consequences

- Each review costs at least 2 API calls (the PR, its files) per 100 files, plus a token
  at most once an hour.
- Fork PRs work: the review belongs to the base repo, whose installation token can read
  the PR.
- Repos without an installation (ingested by URL) can't be reviewed: there's no token to
  read the PR or post with. Their reviews are `SKIPPED`.
- The limits (50 files, 1,500 lines) are guesses, to be tuned against the token budget on
  Day 15.
- The skip reasons that a later event can undo (`draft`, `closed`) are stored as exact
  strings. Other skip reasons are free text.
