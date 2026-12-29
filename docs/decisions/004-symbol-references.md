# 004: Recording which symbols each chunk uses

## Context

To review a PR well, retrieval needs two graph lookups besides vector search (Day 13):

- **definitions** of what the changed code uses: `WHERE symbol_name = 'parseUrl'` (already
  indexed by `(repo_id, symbol_name)`)
- **callers** of what the PR changed: "which chunks use `parseUrl`?"

The second needs, for every chunk, the names it refers to, and an index that can answer
"array contains X" quickly. `code_chunks.referenced_symbols TEXT[]` existed since the Day 2
migration, but was nullable and always empty.

## Decision

**What counts as a reference.** A per-grammar tree-sitter query (`languages.ts`) captures:

- calls: `foo()`, `obj.foo()` (the method name), `new Foo()`
- type names: `x: Foo`, `Promise<Foo>` (TypeScript), annotations (Python)
- decorators: `@Injectable()`, `@cache`
- JSX components: `<Header />` (TSX, JavaScript)
- any PascalCase or CONSTANT_CASE identifier, which catches classes passed as values
  (`providers: [IngestionService]`), enums (`ChunkKind.FUNCTION`) and constants

Then `references.ts` drops: names on import lines, a declaration's own name (`class Foo`),
the chunk's own symbol (recursion), one-letter names (`T`), and a short list of built-ins
(`map`, `push`, `Promise`, `console`, `len`, …). Names are matched to a chunk by line *and*
by appearing in the chunk's text, so the pieces of a split minified line don't all inherit
every name on that line.

**Names, not resolved symbols.** We store `"getRepository"`, not "the `getRepository` method
of `GithubPublicClient` in `github-public.client.ts`".

**Storage.** A migration (`20261214090000_referenced_symbols_gin`) backfills NULLs to `{}`,
makes the column `NOT NULL`, and adds a GIN index. The index is declared in the Prisma schema
(`@@index([referencedSymbols], type: Gin)`) so Prisma knows about it; `NOT NULL` is
hand-written because Prisma can't express it for a list column.

## Alternatives considered

- **Resolve each name to its definition** (follow imports, types, `this.x`). Exact, but it
  needs a type checker per language (the TypeScript compiler API, a Python analyser) and
  breaks on dynamic code. Name matching is one query per grammar and works for every
  language tree-sitter parses.
- **Capture every identifier.** Catches everything, but local variables (`owner`, `repo`,
  `i`) drown the real symbols and inflate the index.
- **A separate `chunk_references(chunk_id, symbol)` table with a B-tree index.** Standard
  normalization, and it allows per-reference data (line, kind). But it is a second write per
  chunk, a join on every lookup, and we don't need per-reference data yet. An array plus GIN
  answers the only query we have.
- **Leave the column nullable.** `referenced_symbols @> ARRAY['x']` is NULL, not false, on a
  NULL row; "empty array" is the honest value for "uses nothing".

## Consequences

- **False positives are expected:** two unrelated methods named `update` look like the same
  symbol. Retrieval ranks and caps results (Day 15), so a wrong caller costs a little prompt
  space; a missed caller would hide a real impact of the PR. We chose recall over precision.
- **False negatives:** calls through a lowercase variable that holds a function
  (`const fn = pick(); fn()`) record `fn`, not the real target. Dynamic dispatch can't be
  resolved by names.
- A small class is one `CLASS` chunk, so its methods' references are the class's.
- Grammars without a reference query (Go, Rust, …) are windowed and get `[]`.
- Adding a language means adding a reference query, and a test with a fixture: tree-sitter
  queries that match nothing fail silently (study guide bug 15.6). The JSX tests caught a
  filter bug that dropped every component name (bug 15.10).
