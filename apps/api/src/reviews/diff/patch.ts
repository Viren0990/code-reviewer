/**
 * Parsing the unified diff format (Day 12): the `patch` GitHub returns for each file
 * of a pull request is the file's hunks, without the `diff --git` / `---` / `+++` header.
 *
 *   @@ -12,7 +12,8 @@ export class Ky {        ← hunk header: old start,count  new start,count  section
 *        const a = 1;                         ← context: in both versions
 *   -    const b = 2;                         ← deleted: old version only
 *   +    const b = 3;                         ← added: new version only
 *   \ No newline at end of file               ← marker about the line above, not a line
 *
 * A count of 1 may be left out (`@@ -3 +3 @@`), and a count of 0 means an empty side:
 * a new file's hunk is `@@ -0,0 +1,5 @@`.
 */

export type DiffLineType = 'add' | 'del' | 'context';

export interface DiffLine {
  type: DiffLineType;
  /** The line without its leading ' ', '+' or '-'. */
  text: string;
  /** Line number in the old file; null for added lines. */
  oldLine: number | null;
  /** Line number in the new file; null for deleted lines. */
  newLine: number | null;
  /** Followed by "\ No newline at end of file". */
  noNewlineAtEnd?: true;
}

export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Text after the second @@: usually the enclosing function or class, as git guessed it. */
  section: string;
  lines: DiffLine[];
}

export class PatchParseError extends Error {}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

export function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const rows = patch.split('\n');
  if (rows[rows.length - 1] === '') rows.pop(); // a final newline is not an extra line

  for (const row of rows) {
    const header = HUNK_HEADER.exec(row);
    if (header) {
      if (hunk) checkCounts(hunk);
      hunk = {
        oldStart: Number(header[1]),
        oldLines: header[2] === undefined ? 1 : Number(header[2]),
        newStart: Number(header[3]),
        newLines: header[4] === undefined ? 1 : Number(header[4]),
        section: header[5],
        lines: [],
      };
      hunks.push(hunk);
      oldLine = hunk.oldStart;
      newLine = hunk.newStart;
      continue;
    }
    if (!hunk)
      throw new PatchParseError(
        `Expected a hunk header, got: ${row.slice(0, 80)}`,
      );

    const marker = row[0];
    const text = row.slice(1);
    if (marker === '\\') {
      // "\ No newline at end of file": about the previous line, which keeps its number.
      const previous = hunk.lines[hunk.lines.length - 1];
      if (!previous) throw new PatchParseError('"\\" marker before any line');
      previous.noNewlineAtEnd = true;
    } else if (marker === '+') {
      hunk.lines.push({ type: 'add', text, oldLine: null, newLine: newLine++ });
    } else if (marker === '-') {
      hunk.lines.push({ type: 'del', text, oldLine: oldLine++, newLine: null });
    } else if (marker === ' ' || row === '') {
      // Some tools strip the space from an empty context line.
      hunk.lines.push({
        type: 'context',
        text,
        oldLine: oldLine++,
        newLine: newLine++,
      });
    } else {
      throw new PatchParseError(`Unexpected diff line: ${row.slice(0, 80)}`);
    }
  }
  if (hunk) checkCounts(hunk);
  return hunks;
}

/** The header's counts must match the lines: otherwise the patch is truncated or corrupt. */
function checkCounts(hunk: DiffHunk): void {
  const old = hunk.lines.filter((l) => l.type !== 'add').length;
  const neu = hunk.lines.filter((l) => l.type !== 'del').length;
  if (old !== hunk.oldLines || neu !== hunk.newLines) {
    throw new PatchParseError(
      `Hunk @@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ has ${old} old and ${neu} new lines`,
    );
  }
}

/**
 * New-file line numbers a review comment can be placed on (the RIGHT side of the diff):
 * added and context lines inside a hunk. GitHub rejects a comment on any other line,
 * which is why Day 17 checks the model's line numbers against this set.
 */
export function commentableLines(hunks: readonly DiffHunk[]): Set<number> {
  const lines = new Set<number>();
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.newLine !== null) lines.add(line.newLine);
    }
  }
  return lines;
}
