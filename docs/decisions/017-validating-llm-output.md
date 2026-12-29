# 017: Validating the model's comments in code, against the diff, before anything is posted

## Context

Day 16 stores what the model wrote (`generated_comments`). Day 18 will post comments on
the pull request as the App. Between the two, the model's output is **untrusted data**:

- It can be malformed: not JSON, the JSON in a code fence, a missing field, a severity we
  never defined, a line `"13"` instead of `13`. DeepSeek treats the schema as guidance only.
- It can point at the wrong place: a file the PR doesn't change, a line outside the diff.
  GitHub refuses a review that has **any** comment it can't place, so one bad line loses
  every comment in the review.
- It can repeat itself: two batches that both see a shared helper, or one issue reported
  on every line it appears.
- It can nitpick or praise, which the instructions forbid and models still do.
- Its text comes from a prompt that contains the PR author's text. An injected PR can try
  to make the bot write `@someone` (a notification sent by the App) or a link the author
  chose.

Telling the model to be careful is already done (decision 016). It lowers the rate of
these failures; it can't bring it to zero, and one failure is enough to lose a review or
post something the App shouldn't.

## Decision

**One pure function, `validateComments(raw, files)`** in
[`review-comments/validate-comments.ts`](../../apps/api/src/review-comments/validate-comments.ts),
checks every comment against Day 12's parsed diff. In order:

| step | rule | on failure |
|---|---|---|
| shape | `{path: string, line: positive integer, severity: one of ours, body: string}` | `malformed` |
| file | after trimming, then normalizing `a/`, `b/`, `./`, `/`, backticks, it's a file of this PR (or a renamed file's old name) | `unknown-file` |
| | and that file was reviewed (not generated, removed, binary or too large) | `file-not-reviewed` |
| line | an added line stays | |
| | an unchanged line inside a hunk moves to the nearest added line, if within **3** lines (`movedFrom` records it) | `unchanged-code` beyond that |
| | outside every hunk | `off-diff` |
| body | links not on `https://github.com/` → `[link removed]`; `@name` → `` `@name` `` (no notification); over 1,200 characters → cut at a sentence | (rewritten, not rejected) |
| value | shorter than 25 characters, starts with praise, or asks for tests/docs | `low-value` |
| severity | below **warning** (so suggestions are not posted by default) | `below-threshold` |
| duplicates | most severe first; on the same line: similar text (word Jaccard ≥ 0.6) is dropped, different points are merged into one comment ("Also: …") | `duplicate` |
| | the same issue on other lines of the same file: one comment, "the same issue appears at lines …" | `same-issue` |
| cap | at most **10** comments, the most severe kept | `over-cap` |

Nothing is dropped silently: every rejection keeps the comment as written, the rule and
a reason. The review row stores all three stages: `generated_comments` (Day 16),
`review_comments` (what Day 18 will post) and `rejected_comments`.

**A repair, at two levels, for replies that can't be read at all**
([`llm-reviewer.ts`](../../apps/api/src/llm/llm-reviewer.ts)):
1. Free: JSON inside a ```` ```json ```` fence or after a sentence is extracted locally.
2. One repair request: the conversation so far, the bad reply as the assistant's turn,
   and "reply again with only the JSON object", at temperature 0. Only once, and never for
   a reply cut off at the output limit (asking again would hit the same limit). If the
   repair fails too, the batch records "… (also after a repair request)" and the other
   batches still count.

Thresholds live in
[`review-comments.config.ts`](../../apps/api/src/review-comments/review-comments.config.ts),
each with its reason.

## Measurements (2026-12-28, DeepSeek Flash, thinking off)

| run | generated | to post | rejected |
|---|---|---|---|
| seeded bugs (5 scenarios) | 5 | 5 (4/4 bugs caught, refactor quiet) | 0 |
| ky #848 | 2 | 1 | 1 suggestion (below threshold) |
| ky #874 | 7 | 6 | 1 suggestion (below threshold) |

Every comment the model wrote in these runs was already on a changed line of a real
file, so off-diff, unknown-file, injection and duplicate rules were exercised only by the
unit tests (24 cases, built from real `+`/` `/`-` patches). They are rare in normal
output, and each one costs a whole review when it happens.

Checking two of #874's six "valid" comments against the code: both describe a real
mechanism (a 400-digit header overflows to `Infinity`; a reset timestamp before 2024 is
read as seconds), and one of them supports itself with **a test that doesn't exist**.
Validation guarantees where a comment goes and what it may contain, **not whether it's
true**. #874 also got 7 comments this time against 4 on Day 16 (temperature 0.2), with
different content.

## Alternatives considered

- **Trust the strict schema.** It only works on Groq, and it checks shape, never
  placement: a schema can't know which lines are in this diff.
- **Post on context lines too.** GitHub accepts them (they're in the diff). Rejected: a
  comment on a line the author didn't change is usually about older code. But models often
  point one line off, so nearby ones move to the change instead of being lost.
- **Drop a whole batch when any comment is bad.** One wrong line would cost every good
  comment in the batch. Comments are judged one at a time.
- **Ask the model to fix bad comments** (wrong line, unknown file). A second call per bad
  comment, with the same model that made the mistake. Moving to the nearest change, or
  dropping, is deterministic and free.
- **Embeddings or another LLM call to find duplicates.** Word overlap is enough for the
  repeats seen so far (the same sentence with a different line number) and is testable.
  Revisit with the evaluation set (Day 20).
- **Strip all links / all Markdown.** Links to github.com (issues, docs in the repo) are
  useful and can't send a reader somewhere an author chose. `@` inside backticks is shown
  but notifies no one.
- **Show suggestions.** Off by default until precision is measured (Day 20). `minSeverity`
  is an option, ready for a per-repo setting.

## Consequences

- Day 18 posts `review_comments` and can count on every one being on a commentable line,
  so one bad comment can't make GitHub refuse the review.
- What the model said, what was kept and why the rest was dropped are all on the row: a
  wrong rejection can be found and fixed, and Day 20 can measure each rule.
- The repair request can double a batch's cost; it only happens when nothing in the reply
  could be read.
- Truth is still unchecked. Precision needs a labelled evaluation set (Day 20); the
  severity threshold and the cap are what limit the damage until then.
- The low-value filter is deliberately narrow (patterns, not judgement), so it will miss
  nitpicks phrased in other ways.
