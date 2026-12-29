// Single source of truth for chunk sizing (decision 003, re-measured on Day 6: decision 006).
//
// Production measures chunks in the embedding model's tokens. 400 content tokens leaves
// room for the file/symbol header (≤ 64 tokens, see embedding-text.ts) and the two special
// tokens inside the model's 512-token window, so nothing is ever cut off.
export const MAX_CHUNK_TOKENS = 400;

// Used when no tokenizer is loaded (unit tests, `chunk:try` without --tokens). Code averages
// ~3 characters per token for this model, so 1000 characters ≈ 330 tokens: the same scale.
export const MAX_CHUNK_CHARS = 1000;

export const CHUNK_OVERLAP_LINES = 3;
