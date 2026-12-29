import type { FileChunk } from '../indexing/chunker/chunker';
import type { ChangedFile } from '../reviews/diff/changed-files';

/**
 * Where a diff touches the new version of a file (Day 13):
 *   - `line`: an added line, at that new line number
 *   - `gap`:  deleted lines, which sat between new lines `line` and `line + 1`
 */
export type Touch =
  { kind: 'line'; line: number } | { kind: 'gap'; line: number };

export function touchesOf(file: ChangedFile): Touch[] {
  const touches: Touch[] = [];
  for (const hunk of file.hunks) {
    let nextNew = hunk.newStart;
    let inDeletion = false;
    for (const line of hunk.lines) {
      if (line.type === 'del') {
        // One gap per run of deleted lines, between the new lines around it.
        if (!inDeletion) touches.push({ kind: 'gap', line: nextNew - 1 });
        inDeletion = true;
        continue;
      }
      inDeletion = false;
      if (line.type === 'add')
        touches.push({ kind: 'line', line: line.newLine! });
      nextNew = line.newLine! + 1;
    }
  }
  return touches;
}

/**
 * An added line touches the chunk it is in. A deletion touches a chunk only if the chunk
 * contains the lines on *both* sides of it: deleting a whole function between A and B
 * changes neither A nor B (the removed function is found by `removedSymbolNames`).
 */
export function chunkIsTouched(
  chunk: { startLine: number; endLine: number },
  touch: Touch,
): boolean {
  return touch.kind === 'line'
    ? chunk.startLine <= touch.line && touch.line <= chunk.endLine
    : chunk.startLine <= touch.line && touch.line + 1 <= chunk.endLine;
}

export interface ChangedChunk extends FileChunk {
  /** Added lines inside this chunk. */
  addedLines: number;
}

/** The head version's chunks that the diff touches: the changed code, with its symbol names. */
export function changedChunks(
  file: ChangedFile,
  headChunks: readonly FileChunk[],
): ChangedChunk[] {
  const touches = touchesOf(file);
  return headChunks
    .filter((chunk) => touches.some((touch) => chunkIsTouched(chunk, touch)))
    .map((chunk) => ({
      ...chunk,
      addedLines: touches.filter(
        (t) => t.kind === 'line' && chunkIsTouched(chunk, t),
      ).length,
    }));
}

/** The text of every deleted line of a file's diff. */
export function deletedText(file: ChangedFile): string {
  return file.hunks
    .flatMap((h) => h.lines.filter((l) => l.type === 'del').map((l) => l.text))
    .join('\n');
}

/** Whether `name` (`Ky.#run` is looked for as `#run`) appears as a whole word in `text`. */
export function mentions(text: string, name: string): boolean {
  const bare = name.slice(name.lastIndexOf('.') + 1);
  const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w$#])${escaped}(?![\\w$])`).test(text);
}

/**
 * Symbols the PR removes: defined in the base version, not in the head version, and
 * named on a deleted line. The last condition matters because the "base" names come from
 * the index, which is the default branch *now*: anything added to it after the PR
 * branched would otherwise look removed (seen on Day 13 with an old ky PR: 33 false
 * removals). A removed definition was on a deleted line, so its name must be there.
 */
export function removedSymbolNames(
  baseNames: Iterable<string>,
  headChunks: readonly FileChunk[],
  deleted: string,
): string[] {
  const head = new Set(
    headChunks.map((c) => c.symbolName).filter((n): n is string => n !== null),
  );
  return [...new Set(baseNames)].filter(
    (name) => !head.has(name) && mentions(deleted, name),
  );
}
