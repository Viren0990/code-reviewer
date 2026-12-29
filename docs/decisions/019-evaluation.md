# 019: An evaluation set of planted bugs and harmless changes, run through the real pipeline

## Context

Until now, "it works" meant a handful of seeded bugs (Day 16) and a few real PRs read by
hand. That can't answer the questions that matter before tuning anything: how many real
bugs does it catch, how often does it complain about code that is fine, and does
retrieval (Days 13–15) earn its cost? A model is also not repeatable, so one run of one
case proves little.

## Decision

**A fixed set of 30 cases** in `apps/api/scripts/eval/cases.ts`: 22 planted bugs and
8 harmless changes, in two real repos we already index (ky and got). Each case is a
one-line or few-line `find → replace` on the indexed file, so it is small, readable and
applies to known code. `npm run eval -- --check` verifies that every `find` still matches
exactly once.

- Bugs are labelled by category (logic, null-handling, async, resource, error-handling,
  security, breaking-change, injection), and some by `needsContext` (the bug is only
  visible from code outside the diff, such as a caller).
- Clean cases are refactors that keep behaviour (a loop becomes a pipeline, `if` instead
  of a ternary, a doc comment). One of them, `in` instead of `Object.hasOwn`, is only
  safe because of a line outside the diff (`Object.create(null)`). That tests whether
  context also prevents false alarms.
- One case deletes a line only (`got-strip-auth-password-kept`). Validation only allows
  comments on added lines (decision 017), so it can never be caught. It is kept to
  measure that known gap honestly instead of hiding it.

**The real pipeline, not a copy.** The runner builds the PR's head from the index's copy
of the file, diffs it with `git diff --no-index`, then runs the same retrieval,
`buildReviewContext`, `generateReview` and `validateComments` as the worker. What is
scored is what would be **posted**, after validation.

**Scored by rules, not by another model.** A bug is *caught* only if a posted comment is
within 2 lines of the change **and** matches the case's `mustMention` pattern (the right
reason, not just the right place). Other verdicts: `wrong-reason`, `suggestion` (only
below the posting threshold), `missed`; for clean cases `quiet` or `false-positive`.
Rules are cheap, repeatable and explainable; a model judge would add its own errors.

**Repeated runs and an ablation.** `--runs N` repeats every case and reports which ones
changed verdict. `--no-context` gives the model only the diff, to measure what retrieval
adds. Results are saved as JSON; the two baselines are committed in
`apps/api/eval-results/`, and later runs are ignored by git.

## Results (2026-12-29, DeepSeek Flash, thinking off, 3 runs each)

| | With retrieval | Diff only |
|---|---|---|
| Recall (caught, right reason) | **67%** (44/66) | 71% (47/66) |
| False positives on clean cases | **0%** (0/24) | 13% (3/24) |
| Precision (posted comments about the bug) | 94% | 94% |
| Needs-context bugs | 0/6 | 0/6 |
| Same verdict on all 3 runs | 29/30 | 28/30 |
| Input tokens per case | ~3,000 | ~770 |
| Time per case | 0.9 s | 0.8 s |

What it says:

- **Retrieval buys precision, not recall.** Its clear win is the clean `in` case: without
  context the model flagged it all 3 times; with context, never. Retrieval costs about
  4× the input tokens.
- **Retrieval delivered, the model didn't use it.** `ky-delay-signature` (an options
  object becomes a positional argument) was missed every time, although the only real
  caller, `Ky.#retryFromError`, was in the prompt. Recording what each prompt contained
  (`context` in the results) showed this; without it we'd have blamed retrieval.
- **Context can also distract.** `got-decompress-error-dropped` (`destroy(error)` →
  `destroy()`) was caught 3/3 diff-only and 0/3 with context, whose chunks included the
  decompression-error tests. A plausible reading is "it's tested, so it's fine"; it is
  one case, so it is a lead, not a conclusion.
- **Weak spots:** breaking changes (0/6), async (0/3 with context), and off-by-one in
  got's retry limit (flips between runs).
- **Strong spots:** inverted conditions, unbounded waits, resource leaks, prototype
  pollution, and the prompt injection, caught every time.

## Consequences

- We now have numbers to quote and a baseline to beat. Any prompt, weight or model change
  is judged by rerunning the set, not by reading one PR.
- 30 cases is small: one case is 4.5 points of recall. Differences of one or two cases
  are noise; differences that hold across 3 runs (like the false positive) are not.
- The cases are written by us, so they reflect bugs we thought of. Real PRs with known
  outcomes, and 👍/👎 reactions on posted comments, are the next sources.
- Planted bugs are known to the authors of the set; a model may have seen ky and got
  during training. Recall here is probably an upper bound for unfamiliar code.
- Next experiments the set makes cheap: a prompt that asks explicitly about callers when
  a signature changes, down-ranking tests in context, and comparing models (Groq vs
  DeepSeek).
