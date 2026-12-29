import { buildEmbeddingText } from '../indexing/embedding/embedding-text';
import type { ChangedFile } from '../reviews/diff/changed-files';
import type { DiffHunk } from '../reviews/diff/patch';

export interface HunkQuery {
  filePath: string;
  newStart: number;
  /** Exactly what gets embedded. */
  text: string;
  /** Added plus deleted lines: how much the hunk changes. */
  changes: number;
}

/**
 * The text a hunk is embedded with (Day 14): its new version (context and added lines),
 * under the same `file:` / `symbol:` header as indexed chunks, so a hunk and a chunk of
 * similar code embed alike. git's section heading (the enclosing function) stands in for
 * the symbol. Lines are added until the token budget is reached; the model would cut
 * the rest off anyway.
 */
export function hunkQuery(
  filePath: string,
  hunk: DiffHunk,
  countTokens: (text: string) => number,
  maxTokens: number,
): HunkQuery | null {
  const newLines = hunk.lines
    .filter((line) => line.type !== 'del')
    .map((line) => line.text);
  if (!newLines.some((line) => line.trim() !== '')) return null; // a pure deletion: nothing new to compare

  const symbolName = hunk.section.trim() || null;
  let text = buildEmbeddingText(
    { filePath, symbolName, content: newLines[0] },
    countTokens,
  );
  for (let end = 2; end <= newLines.length; end++) {
    const longer = buildEmbeddingText(
      { filePath, symbolName, content: newLines.slice(0, end).join('\n') },
      countTokens,
    );
    if (countTokens(longer) > maxTokens) break;
    text = longer;
  }
  const changes = hunk.lines.filter((line) => line.type !== 'context').length;
  return { filePath, newStart: hunk.newStart, text, changes };
}

/** The hunks worth searching for: of reviewed files, biggest change first, at most `max`. */
export function hunkQueries(
  files: readonly ChangedFile[],
  countTokens: (text: string) => number,
  maxTokens: number,
  max: number,
): HunkQuery[] {
  return files
    .filter((file) => file.notReviewed === null)
    .flatMap((file) =>
      file.hunks.map((hunk) =>
        hunkQuery(file.path, hunk, countTokens, maxTokens),
      ),
    )
    .filter((query): query is HunkQuery => query !== null)
    .sort((a, b) => b.changes - a.changes)
    .slice(0, max);
}
