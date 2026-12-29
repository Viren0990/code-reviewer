// The embedding model and everything that must agree with it (decision 006).

/**
 * bge-small-en-v1.5: 384 dimensions, a 512-token window, runs on CPU through
 * transformers.js. The Xenova/ copy ships the ONNX weights transformers.js loads.
 */
export const EMBEDDING_MODEL = 'Xenova/bge-small-en-v1.5';

/** 8-bit weights: 1.8× faster than fp32, vectors agree at cosine 0.996 (measured on our code). */
export const EMBEDDING_DTYPE = 'q8' as const;

/** Must equal the column type `vector(384)` in schema.prisma. */
export const EMBEDDING_DIMENSIONS = 384;

/** The model's window. Anything past it is silently cut off before embedding. */
export const EMBEDDING_MAX_TOKENS = 512;

/** The file/symbol header in front of each chunk (see embedding-text.ts) stays under this. */
export const EMBEDDING_HEADER_MAX_TOKENS = 64;

/** Texts per model call: bigger batches are faster per chunk, up to the CPU's limit. */
export const EMBEDDING_BATCH_SIZE = 32;

/**
 * bge is trained with this prefix on short *queries* (never on the passages being
 * searched). Use it when embedding a search query, e.g. in scripts/search.ts.
 */
export const QUERY_INSTRUCTION =
  'Represent this sentence for searching relevant passages: ';
