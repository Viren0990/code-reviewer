import { chunkFile } from '../indexing/chunker/chunker';
import { toChangedFile } from '../reviews/diff/changed-files';
import {
  changedChunks,
  chunkIsTouched,
  deletedText,
  mentions,
  removedSymbolNames,
  touchesOf,
} from './changed-symbols';

// A small module, before and after a PR, with the diff git produces between them.
const HEAD = `export function add(a: number, b: number) {
  return a + b;
}

export function sub(a: number, b: number, c = 0) {
  return a - b - c;
}

export function mul(a: number, b: number) {
  return a * b;
}
`;
// Before: sub had two parameters, and a function div sat between sub and mul.
const PATCH = `@@ -2,12 +2,8 @@ export function add(a: number, b: number) {
   return a + b;
 }
 
-export function sub(a: number, b: number) {
-  return a - b;
-}
-
-export function div(a: number, b: number) {
-  return a / b;
+export function sub(a: number, b: number, c = 0) {
+  return a - b - c;
 }
 
 export function mul(a: number, b: number) {`;

const file = toChangedFile({
  filename: 'src/math.ts',
  status: 'modified',
  additions: 2,
  deletions: 6,
  patch: PATCH,
});

it('the fixture patch is valid (else toChangedFile marks it unparseable)', () => {
  expect(file.notReviewed).toBeNull();
});

describe('touchesOf / chunkIsTouched', () => {
  it('records added lines, and each run of deleted lines as a gap between new lines', () => {
    expect(touchesOf(file)).toEqual([
      { kind: 'gap', line: 4 },
      { kind: 'line', line: 5 },
      { kind: 'line', line: 6 },
    ]);
  });

  it('a gap touches a chunk only if the chunk has lines on both sides of it', () => {
    expect(
      chunkIsTouched({ startLine: 1, endLine: 3 }, { kind: 'gap', line: 3 }),
    ).toBe(false); // deletion right after it
    expect(
      chunkIsTouched({ startLine: 4, endLine: 6 }, { kind: 'gap', line: 3 }),
    ).toBe(false); // deletion right before it
    expect(
      chunkIsTouched({ startLine: 1, endLine: 6 }, { kind: 'gap', line: 3 }),
    ).toBe(true); //  deletion inside it
  });
});

describe('changedChunks', () => {
  it('names the functions the diff changes, not their neighbours', async () => {
    const chunks = await chunkFile('src/math.ts', HEAD);
    const changed = changedChunks(file, chunks);
    expect(changed.map((c) => [c.symbolName, c.addedLines])).toEqual([
      ['sub', 2],
    ]);
  });
});

describe('removedSymbolNames', () => {
  it('finds a function the PR deleted', async () => {
    const chunks = await chunkFile('src/math.ts', HEAD);
    expect(
      removedSymbolNames(
        ['add', 'sub', 'div', 'mul'],
        chunks,
        deletedText(file),
      ),
    ).toEqual(['div']);
  });

  it('ignores names the base has but no deleted line mentions (added to main after the PR branched)', async () => {
    const chunks = await chunkFile('src/math.ts', HEAD);
    expect(
      removedSymbolNames(['div', 'pow'], chunks, deletedText(file)),
    ).toEqual(['div']);
  });
});

describe('mentions', () => {
  const text = 'async #parseJson(text, timeoutMs) {\n  return $helper(a_b);';
  it.each([
    ['Ky.#parseJson', true],
    ['parseJson', false],
    ['$helper', true],
    ['a_b', true],
    ['Ms', false],
  ])('%s → %s', (name, expected) =>
    expect(mentions(text, name)).toBe(expected),
  );
});
