# 006: The embedding model, and chunk sizes in real tokens

## Context

Chunks need vectors for similarity search. The column is `vector(384)`. Decision 003 sized
chunks at 1000 characters as an estimate, for all-MiniLM-L6-v2's ~256-token limit, to be
re-measured "once we know the real tokenizer". We chunked this repo's source plus two
third-party files (BullMQ's worker, isomorphic-git's single-file build) and counted tokens
with the real tokenizer:

| Measure | Result |
|---|---|
| characters per token, median / 10th percentile / worst (minified) | 3.0 / 2.2 / 1.2 |
| largest 1000-char chunk | 460 tokens |
| chunks over 256 tokens | 415 of the sample: MiniLM would silently cut all of them off |

So the character estimate was wrong for MiniLM, and no character budget is safe: the same
1000 characters are 330 tokens of ordinary code and 850 tokens of minified code.

## Decision

**Model: `bge-small-en-v1.5`** (Xenova ONNX copy), run locally through transformers.js.
384 dimensions (fits the column), a **512-token** window, and better retrieval scores than
MiniLM at the same size. CLS pooling, normalized vectors. Search queries get bge's
instruction prefix; code chunks don't.

**8-bit weights (`q8`).** Measured on 47 chunks: 1.4 s vs 2.5 s for fp32 (1.8× faster),
and q8 vectors agree with fp32 at cosine ≥ 0.994 (mean 0.996), far too close to change a
ranking.

**Chunks are sized in real tokens.** The chunker takes a `SizeBudget`
(`max`, `measure`, `newlineCost`). The pipeline passes the model's tokenizer with
`MAX_CHUNK_TOKENS = 400`; tests and `chunk:try` without `--tokens` use characters. A text's
token count is the sum of its lines' counts (the tokenizer splits on whitespace), so each
line is measured once. 400 content tokens + a header of at most 64 tokens + 2 special tokens
= 466 < 512: nothing is ever truncated.

**What gets embedded** is `file: <path>\nsymbol: <name>\n\n<code>` (`embedding-text.ts`),
so the vector knows where the code lives. `content_hash` is the SHA-256 of exactly that text.

**Windows are split evenly.** Before each window, the splitter looks at what's left: if it
fits, it takes it all; otherwise it aims for an equal share. A 1.1-budget function becomes
two windows of ~0.55, not 1.0 + 0.1.

## Alternatives considered

- **all-MiniLM-L6-v2** (the original plan): same size, but a 256-token window, half our
  chunks would be truncated, or chunks would have to shrink to ~250 tokens each.
- **A hosted embedding API** (OpenAI, Voyage, Cohere): better code models, but a paid key,
  a network call per batch, rate limits, and repo code sent to a third party. Can be
  swapped in later behind `embedPassages`; the column size would change with it.
- **fp32 weights:** no measurable quality gain for 1.8× the time.
- **Keep a character budget, set lower** (e.g. 600): still overflows on dense code, and
  wastes the window on ordinary code. The tokenizer is already loaded for embedding, so
  counting real tokens is cheap.
- **Reuse embeddings by `content_hash` now.** Today the ingest job deletes all of a repo's
  files before re-chunking, so there's never an old vector to reuse. Deferred to Day 11,
  which re-indexes only changed files. The hash is computed now so Day 11 can rely on it.
  **Done on Day 11** (decision 011): `chunk-files` copies the vector of an old chunk with
  the same hash.
- **Merge tiny `WINDOW` chunks** (e.g. a lone `const x = 1;` between two functions): a
  chunk is one contiguous line range, and merging non-adjacent windows would break that.
  Left as is; they are cheap.

## Consequences

- First run downloads the model (~35 MB) from Hugging Face and caches it under
  `node_modules/@huggingface/transformers/.cache`. Production images should bake it in.
- Embedding is ~30 ms per chunk on a laptop CPU: a 10,000-chunk repo takes ~5 minutes on
  one worker. The `embedding` queue scales by adding worker processes.
- Changing the model means re-embedding everything, and a migration if the dimension changes.
- `scripts/search.ts` (`npm run search`) is the manual check that search works. It scans
  every chunk of a repo; Day 14 adds an HNSW index.
- Jest needs `--experimental-vm-modules` (now in `npm test`) because web-tree-sitter loads
  its WASM with a dynamic `import()`.
