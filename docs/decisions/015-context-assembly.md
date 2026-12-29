# 015: Context assembly: weighted RRF, a fixed token budget, and batches

## Context

Days 13–14 retrieve four kinds of material for a PR: the changed functions (head
version), callers of what changed, definitions of what the changed code uses, and code
that looks like each hunk. On ky #849 that's 55 chunks after merging, roughly twice
what fits. The same chunk often arrives from two retrievers, or as two overlapping
chunks (a split function, a window). The graph ranks by "source before tests, then
path", the vector search by distance. The two scales can't be compared.

The LLM (Day 16) will take one prompt per call. Cost and latency grow with its length,
and models use the middle of a long prompt poorly ("lost in the middle", Liu et al.
2023). The review limits from Day 12 (50 files, 1,500 changed lines) allow diffs far
bigger than any single prompt we'd want to send.

## Decision

**Budget.** One prompt: `REVIEW_INPUT_TOKENS` 12,000, minus 1,500 reserved for Day 16's
instructions, leaves 10,500. The diff may use at most half (5,250). Changed functions in
full may use at most half of what the diff leaves, and context gets the rest. Any room
one part doesn't use goes to the others.

**Counting.** Llama 3's tokenizer (`Xenova/llama-3-tokenizer`), the family the Day 16
model is expected to be. Measured on all 4,813 ky + got chunks:

| estimate | vs Llama 3 tokens |
|---|---|
| characters ÷ 4 | **undercounts 44% of chunks** (3.99 chars/token on average, so half are below) |
| characters ÷ 3 | undercounts 56 chunks |
| bge-small's WordPiece | median **+36%** (wastes a third of the budget) |
| GPT-4o's tokenizer | total within 1.2% of Llama 3 |

The final prompt is counted again as a whole, and the weakest context is dropped if it's
over. Tokens don't quite add up across block boundaries.

**Ranking: weighted reciprocal rank fusion.** Each list a chunk appears in adds
`weight × prior × confidence / (60 + rank)`:

- weight: callers 1, definitions 1, similar code 0.5 (graph results are facts about the
  code, vector results are "looks like").
- prior: test chunks 0.5, docs 0.3, unless they were retrieved for a test or docs change.
- confidence: 0.5 for a caller of a changed *method* that never mentions the method's
  class and isn't in its file (`Object.create` found as a caller of `Ky.create`).
- Callers and definitions add up across lists: a chunk that calls two changed functions
  is affected twice. Similar code counts **once, at its best rank**. On #849, a 5-line
  chunk was "similar" to 8 hunks and ranked first on that alone (hubness again, Day 14).

**Deduplication.** The same chunk from several lists is one entry with all its reasons.
Chunks of one file and version that share ≥ 50% of the shorter one's lines are merged
into the better one, which takes the wider range if the other contains it. Context that
overlaps the changed code merges into the changed code. A changed function is left out
when the diff already shows ≥ 80% of its lines (new code, mostly).

**Batches.** If the diff is bigger than its share, the PR is reviewed in several prompts:
source files first, then biggest first, packed first-fit. A file bigger than one prompt is
split by hunks, and a hunk bigger than one prompt is cut, with a note in the prompt and
the cut recorded. Each batch gets only the context retrieved for its own files.

**Layout.** `<context>` (least relevant first), then `<changed_code>`, then `<diff>`
with new-file line numbers on every line. The best context sits next to the change. The
diff sits at the end, next to the question Day 16 asks. Every block's header gives its
path, line range, version (this PR / default branch) and up to three reasons.

**Explainability.** Every batch records what's in (section, score, tokens, reasons) and
what was left out and why ("needs 237 tokens, 127 left", "the diff already shows 86% of
it", "trimmed to fit the total"). `npm run review:context` prints both, and `--prompt`
prints the prompt itself.

## Measurements (ky, `npm run review:context`)

| PR | reviewed lines | prompts | per prompt (of 10,500) |
|---|---|---|---|
| #867 | 49 | 1 | 7,322: diff 1,168, changed 1,199, context 4,912; 2 left out |
| #880 | 86 | 1 | 10,248: diff 1,718, changed 1,825, context 6,671 |
| #849 | 167 | 1 | 10,422: diff 3,041, changed 2,765, context 4,578; 22 left out |
| #848 | 701 | 3 | 7,333–10,466 |
| #874 | 1,499 | 6 | 5,398–10,453 |

The test/docs prior, measured as the share of context tokens from tests and docs:

| | prior off | prior on |
|---|---|---|
| the 5 PRs as they are (they all change tests too) | no change on 4; #874 9,593 → 8,935 | |
| #874, source files only | 2,617 of 8,307 | **1,134 of 8,417 (−57%)** |
| #849, #848, #880, source files only | no change | |

The prior only matters when the budget binds *and* tests compete for it. When everything
fits, ranking changes the order, not the content.

## Alternatives considered

- **Raw score fusion** (normalize distances and graph ranks into one score): the scales
  mean different things, and normalizing needs per-query tuning. RRF uses only ranks.
- **Plain RRF, summing every list:** rewarded the hub chunk on #849. Summing is right for
  agreement *between* retrievers, wrong for repeats *within* the vector retriever.
- **Fill the whole model window (128k):** costs more per review, slower, and the middle
  of a long prompt is used poorly. The budget can grow on Day 16 if reviews miss things.
- **Truncate a big diff instead of batching:** the reviewer would silently not see parts
  of the PR. Batching costs more calls, but every changed line is reviewed (cuts only
  for a single hunk bigger than a prompt, and they're recorded).
- **Estimate tokens as characters ÷ 4:** undercounted 44% of chunks.
- **Drop tests and docs entirely:** a PR that changes tests needs similar tests, and a
  docs change needs the code it describes. A prior keeps them for those cases.

## Consequences

- A big PR costs several LLM calls. #874 (1,499 lines, at the Day 12 limit) is 6 calls.
  Day 16 must merge comments from batches. The 1,500-line limit stays until cost is
  measured.
- Changed functions take a fixed share. A big class split into many changed chunks may
  not all fit; they're recorded as left out.
- The tokenizer (a few MB) downloads on first use, like the embedding model. A
  production image should include it.
- If Day 16's model isn't Llama-family, change `REVIEW_TOKENIZER`; Groq reports the real
  prompt tokens per call, which Day 16 should compare with our count.
- The weights and priors (0.5, 0.3, 0.5) are starting values chosen by reasoning, not
  tuned. Day 20's evaluation set is where to tune them.
