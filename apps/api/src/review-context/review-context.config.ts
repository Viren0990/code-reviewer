/**
 * The token budget for one review prompt (Day 15). The LLM provider reports the prompt's real token
 * count with every response, so the estimate is checked per call (Day 16).
 */

/**
 * The builder's default: everything sent to the model in one call. Each LLM provider sets
 * its own (src/llm/llm.config.ts): 5,500 on Groq's free tier, whose per-minute limit
 * refuses bigger requests; 12,000 on DeepSeek. Even where the model reads 1M tokens, stay
 * far below: cost and latency grow with it, and models use a long middle section poorly
 * (study guide §18.6).
 */
export const REVIEW_INPUT_TOKENS = 12_000;

/** Kept free for the review instructions (~400 tokens) and the chat format and schema
 *  Groq adds around them (measured ~300, Day 16). */
export const INSTRUCTIONS_RESERVE_TOKENS = 800;

/** The diff may use at most this share of what's left; context gets the rest, and any
 *  part of it the diff didn't need. */
export const DIFF_SHARE = 0.5;

/**
 * Counted with GPT-4o's tokenizer (o200k), the vocabulary gpt-oss uses (Day 16; Day 15
 * assumed a Llama model, which Groq doesn't offer this key). DeepSeek has its own; every
 * call logs its real count next to ours. Measured on all 4,813 chunks
 * of ky and got (Day 15): characters ÷ 4 undercounts 44% of chunks, bge's WordPiece
 * overcounts the median chunk by 36%, o200k is within 1.2% of Llama 3 in total.
 */
export const REVIEW_TOKENIZER = 'Xenova/gpt-4o';

/** Reciprocal rank fusion's constant: score = Σ weight / (RRF_K + rank). 60 is the usual value. */
export const RRF_K = 60;

/** How much each retriever's results count. Graph results are precise; vector results are "looks like". */
export const RETRIEVER_WEIGHT = {
  caller: 1,
  definition: 1,
  similar: 0.5,
} as const;

/**
 * Tests and docs are worth less than source *unless* they were retrieved for a test or
 * doc change. On ky, the readme and tests outranked source for every query (Day 6).
 */
export const OTHER_KIND_PRIOR = { test: 0.5, docs: 0.3 } as const;

/**
 * Whether a chunk found in several lists of one retriever adds up all of them. A caller
 * of two changed functions is affected twice; but a chunk "similar" to many different
 * hunks is usually a hub (Day 14), not twice as relevant: it counts once, at its best rank.
 */
export const SUM_ACROSS_LISTS = {
  caller: true,
  definition: true,
  similar: false,
} as const;

/** Changed functions in full may use at most this share of what the diff leaves; the rest is
 *  for callers, definitions and similar code, and flows back if they don't need it. */
export const CHANGED_CODE_SHARE = 0.5;

/** A changed function is shown in full unless the diff already shows this share of its lines. */
export const DIFF_SHOWS_ENOUGH = 0.8;

/**
 * The graph matches names, not symbols (Day 13): a "caller" of the changed `Ky.create`
 * may call `Object.create`. A caller of a changed method that never mentions the method's
 * class, outside the class's own file, counts this much.
 */
export const UNSURE_CALLER_PRIOR = 0.5;

/** Two chunks of one file that share at least this share of the shorter one's lines are one. */
export const OVERLAP_MERGE_SHARE = 0.5;
