# 013: Graph retrieval: changed symbols, their callers and their definitions

## Context

A reviewer can't judge a diff from the diff alone. Changing a function's signature is
only a bug if a caller still uses the old one; a new line calling `helper(x)` is only
right if `helper` takes `x`. Day 4 stored both halves of a name-based code graph in the
index: `symbol_name` (what a chunk defines) and `referenced_symbols` (names it uses, with
a GIN index).

Two facts shape the design:
- The index holds the **default branch**. The PR's head code isn't in it: new functions
  aren't indexed, and changed files are indexed in their old version.
- The PR's base isn't the index either. `main` keeps moving, so the index can be ahead of
  the commit the PR branched from.

## Decision

For each reviewed file, **fetch its head version** (contents API, raw, at `head_sha`; this
works for fork PRs, whose heads GitHub keeps in the base repo) and **chunk it with the
indexing chunker**. Then:

1. **Changed chunks:** head chunks touched by the diff. An added line touches its chunk.
   A run of deleted lines touches a chunk only if the chunk spans both sides of it, so
   deleting a whole function between A and B doesn't mark A or B as changed.
2. **Removed symbols:** names the index has for the file (old path for renames), that the
   head doesn't define, **and that appear on a deleted line**. The last test
   protects against the index being ahead of the PR's base.
3. **Callers** of every changed or removed symbol (by bare name: `Ky._retry` is called as
   `_retry`): the PR's own head chunks first, then the index through the GIN index
   (`referenced_symbols @> ARRAY[name]`), excluding the PR's files (their indexed copy is
   stale). One query for all symbols, using `CROSS JOIN LATERAL` to limit each to 5,
   ordered source before tests, with `count(*) OVER ()` for the total. Callers that are
   themselves in the diff are counted (`inDiff`) but not repeated.
4. **Definitions** of the names the changed code uses: from the PR's head first (so a
   brand-new function, or a helper the PR also changes, resolves to its new version),
   then the index. Methods are stored qualified, so a name matches `symbol_name` exactly
   or as its last `.segment`. For names used by source code, test files are excluded.

Caps: 20 symbols for callers, 30 for definitions, 5 callers and 2 definitions each.
`constructor`, `__init__`, `default` and `main` are never looked up.

The review worker runs this (with Day 14's search) after the diff checks. `npm run
review:context -- <owner/repo> <pr>` runs it on any public PR without the App.

## Alternatives considered

- **Use only the index:** cheaper, but it doesn't contain the PR's code. A new function
  would have no definitions, and changed files would show their old callers and lines.
- **Fetch the PR's base files (at the merge base) to find removed symbols:** exact, but
  costs one compare call plus one request per file. Requiring a name to appear on a deleted
  line removed all 33 false positives on ky #849 at no extra cost. A function deleted
  without its name on a deleted line is impossible, since its definition line was deleted.
- **Resolve symbols with a type checker** (TypeScript's language service, LSP): precise
  (`Object.create` vs `ky.create`), but per-language, slow, and it needs the whole project
  and its dependencies. Name matching is language-agnostic and cheap; caps limit the noise.
- **A `LIKE '%.' || name` suffix match:** `_` is a `LIKE` wildcard, and names like
  `_retry` are common. `right(symbol_name, len + 1) = '.' || name` is exact.

## Consequences

- Verified on real code (2026-12-21): changing the signature of ky's `validateAndMerge`
  returned its 12 callers, source first; deleting `mergeHooks` returned its 2 callers,
  one of them in the PR's own head code (a call the PR forgot to remove). On ky #849,
  the callers of the changed private methods and the definitions of what they use.
- Name collisions remain: `create` also matches `Object.create(...)`. Day 15's ranking and
  budget decide how much of that reaches the model.
- One request per reviewed file for its head version (≤ 50 with the Day 12 limit).
- The definitions query reads all of a repo's named chunks (the suffix match can't use the
  `(repo_id, symbol_name)` index). Fine at thousands of chunks; an expression index on the
  bare name would fix it at scale.
- Found on the way and fixed: calls to `#private` methods weren't references (tree-sitter
  calls them `private_property_identifier`), and the crawler dropped a source file whose
  doc comment had a 1,200-character line.
