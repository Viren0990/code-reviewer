# 003: Chunking source files for embedding

## Context

Each indexed file is split into chunks that are embedded and searched during
review. A chunk has to be small enough for the embedding model and meaningful
on its own. A function cut in half, or the same code embedded twice, makes
search results worse and costs embedding time and storage.

## Decision

**Syntax-aware chunks**

- Files with a grammar (`.ts`, `.tsx`, `.js`, `.jsx`, `.py`) are parsed with
  tree-sitter. Everything else is split into plain line windows.
- Only top-level definitions are chunked. A definition inside another function,
  class or method is part of that chunk, not a separate one.
- A function becomes one `FUNCTION` chunk. A function that is too big is split
  into windows that keep its name. Arrow functions and function expressions
  assigned to a `const`/`let`/`var` count as functions.
- A class that fits the budget becomes one `CLASS` chunk. A class that is too
  big becomes one `METHOD` chunk per method, named `Class.method`. Its leftover
  lines (header, fields, decorators) become `CLASS` chunks named after the
  class, so the class name is still findable. A leftover that is only `}` is
  dropped.
- Interfaces, type aliases and enums become `TYPE` chunks.
- A chunk starts at its `export`, its decorators and an adjoining doc comment,
  not at the keyword. For NestJS the decorator is the meaning (`@Processor`,
  `@Post()`).
- Lines that belong to no definition (imports, top-level statements) become
  `WINDOW` chunks, so every non-blank line is embedded exactly once (apart from
  window overlap).
- Several definitions can share a line (`function a(){} function b(){}`,
  minified code), and chunks are whole lines. The first definition claims the
  shared line. A later one starts on the line after it, and is dropped if it
  has no lines left. The trade-off: a later definition's code on a shared line
  is embedded under the first definition's name, and a definition that fits
  entirely on a shared line gets no chunk or symbol name of its own. Without
  this, each definition on a minified line would claim the whole line, and
  the line would be embedded once per definition.

**Sizes**

- `MAX_CHUNK_CHARS = 1000` and `CHUNK_OVERLAP_LINES = 3` live only in
  `chunker.config.ts`. Both are estimates to re-measure on Day 6.
- **Superseded on Day 6 by [006](006-embeddings.md):** the pipeline now sizes chunks in
  real model tokens (`MAX_CHUNK_TOKENS = 400`); the character budget remains for tests.

**Failure handling**

- The chunker never fails a file. If a grammar can't load or a file can't be
  parsed, it logs a warning and falls back to plain windows.

**`TYPE` chunk kind**

- `chunk_kind` gained a `TYPE` value (migration `chunk_kind_type`). Type
  definitions are useful review context, and mapping them to `CLASS` would
  mislabel them. Adding an enum value is additive, so the migration is safe.
- `Chunk.kind` is typed as Prisma's `ChunkKind`, so a kind the database doesn't
  know is a compile error, not a Postgres enum error at insert time.

## Alternatives considered

- **Chunk every query match.** A class and each of its methods were all
  chunked, so most lines were embedded twice (1.6–2x the file size), and windows
  of a big class were mislabelled as `CLASS`.
- **Fixed-size windows for everything.** Simple, but it splits functions at
  arbitrary lines and loses symbol names.
- **Map interfaces to `CLASS`.** No migration, but it mislabels them and makes
  "find the type X" impossible to tell apart from classes.

## Consequences

- A small class is one chunk, so its methods can't be looked up by
  `Class.method`. Symbol lookup has to handle a method that lives inside a
  `CLASS` chunk.
- Decisions that need tree nodes (ancestors, class body, siblings) must happen
  before `tree.delete()`. `findDefinitions` returns plain data only.
- `scripts/try-chunker.ts` reports uncovered lines, over-budget chunks and the
  embedded/file size ratio. Run it after every chunker change.
