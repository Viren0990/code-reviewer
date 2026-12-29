# 018: Posting one review per commit, at most once, with a marker GitHub keeps for us

## Context

Day 17 leaves validated comments on the review row (`review_comments`). Day 18 puts them
on the pull request. It's the first step whose effect is outside our system: a database
rollback can't take a posted review back, and a duplicate is visible to everyone on the PR.

The job can fail at any point and BullMQ retries it. The hard case is a crash *after*
GitHub accepted the review and *before* our database recorded it: the database then
says "not posted" while GitHub says "posted".

## Decision

**One review per commit** (`POST /repos/{o}/{r}/pulls/{n}/reviews`): a summary body, one
line comment per validated comment (`{path, line, side: "RIGHT"}`), `commit_id` = the
reviewed head SHA, and `event: "COMMENT"` always. The App never approves or requests
changes.

**At most once, by asking GitHub.** Every review body ends with a hidden marker,
`<!-- ai-pr-reviewer:review=<review row id> -->`. Before posting, the worker lists the
PR's reviews; if one carries its marker, that review's id is recorded and nothing is
posted. The marker check runs before the "is this still the head?" check, so a review
posted just before a crash is recorded even if the PR has moved on since.

**A checkpoint before the side effect.** The validated comments (plus what the model said
and what was rejected) are saved on the row as soon as validation finishes. A retry that
finds `review_comments` filled skips the diff, retrieval and the model, and only posts:
no second bill, and no different comments from a model that isn't repeatable.

**Order of the publish step** ([`review-publisher.ts`](../../apps/api/src/review-posting/review-publisher.ts)):

| step | result |
|---|---|
| no comments after validation | post nothing; `POSTED`, `comments_posted = 0` |
| our marker on a review of the PR | record its id; `POSTED`, no second post |
| PR gone / head moved | `SKIPPED` / `SUPERSEDED`, nothing posted |
| POST accepted | `POSTED`, `github_review_id`, `comments_posted` |
| POST refused with 422 (a line GitHub can't place) | post the same review with the comments listed in its body; `POSTED`, the refusal kept in `error` |
| POST refused with another 4xx (403 permission, 404) | `GithubRefusedError` → `UnrecoverableError` → `FAILED` |
| 5xx / network | job retry; the marker catches a review that was created anyway |

**What the review says** ([`render-review.ts`](../../apps/api/src/review-posting/render-review.ts)):
a heading with the short SHA, the count by severity, how many comments validation left
out and why, and a one-line caveat that a model wrote it and can be wrong. Each line
comment starts with its severity (🔴 Critical, 🟠 Warning, 🔵 Suggestion).

## Verified (2026-12-28)

The App installed on a test repo; a PR changing two `,` to `;` in a TSX object literal:
two 🔴 Critical comments from `viren-code-reviewer[bot]` on new lines 19 and 20, posted
6.7 s after the push. Row: `POSTED`, `github_review_id` 6526386013, `comments_posted` 2,
nothing rejected. Unit tests cover the marker (found, someone else's, found after the
head moved), the 422 fallback, other refusals, nothing to post, a moved head, the
checkpoint resume and the exact request sent to GitHub.

## Alternatives considered

- **Separate comments** (`POST /pulls/{n}/comments`, one per finding): a notification
  each, partial failure possible (comment 3 of 5 fails: retry posts 1–2 again), and no
  single id to record.
- **Database-only idempotency** (a "posting" status set before the POST): it can't tell
  "crashed before the POST" from "crashed after it", so a retry must either risk a
  duplicate or risk never posting. Only GitHub knows; the marker asks it.
- **An idempotency key header:** GitHub's API doesn't offer one for reviews.
- **A "✅ no issues found" review on clean PRs:** noise on every push, and a claim the
  validator can't back (decision 017). Silence instead.
- **`APPROVE` / `REQUEST_CHANGES`:** the model can be wrong; it mustn't gate merges.
- **Check runs** ("AI review in progress" in the PR's checks): needs the `checks: write`
  permission, which the App doesn't have. Adding a permission makes every installation
  approve it again. Deferred to Day 19.
- **Regenerating on retry** instead of the checkpoint: costs a model call and could post
  comments different from the ones recorded.

## Consequences

- A retry after any failure posts at most one review per row. The remaining gap: two
  workers running the same review at the same instant could both pass the marker check.
  BullMQ's job lock makes that rare (a stalled job re-run while the first still runs),
  and the marker makes a duplicate easy to spot.
- Listing the PR's reviews costs one GitHub call per post (more for a PR with over 100
  reviews).
- A review can still be posted on a PR closed during the review (only the head is
  re-checked). Harmless, and the author sees why it arrived.
- A new commit gets a new review; older reviews stay on the PR (GitHub marks their
  comments "outdated" when the lines change).
- The whole pipeline is now live: webhook → installation token → diff → context →
  model → validation → review on GitHub.
