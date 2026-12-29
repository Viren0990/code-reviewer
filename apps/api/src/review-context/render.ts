import type { DiffHunk } from '../reviews/diff/patch';
import type { ChangedFile } from '../reviews/diff/changed-files';
import type { RankedChunk } from './fusion';

/**
 * How the reviewer sees the PR (Day 15). Plain text with XML-style tags: every model
 * family follows them, and Day 16's instructions can refer to "the <diff>".
 *
 *   <context>       related code, least relevant first, so the best sits next to the change
 *   <changed_code>  the changed functions in full, after the change
 *   <diff>          the change itself, last: closest to the question Day 16 asks
 *
 * Every block says where it comes from (path and lines), and why it was included.
 */

export const CONTEXT_INTRO =
  'Code from the repository that the change may affect or depend on, least relevant first. ' +
  '"default branch" code is as it was before this pull request; it may have moved since.';
export const CHANGED_INTRO =
  'The functions and classes this pull request changes, in full, as they are after the change.';
export const DIFF_INTRO =
  'The change. Each line starts with its line number in the new file (blank for deleted lines), then +, - or a space.';

export function renderChunk(chunk: RankedChunk): string {
  const version =
    chunk.source === 'pull_request' ? 'this PR' : 'default branch';
  const name = chunk.symbolName ? ` ${chunk.symbolName}` : '';
  return `--- ${chunk.filePath}:${chunk.startLine}-${chunk.endLine}${name} (${version}) — ${shortReasons(chunk.reasons)}\n${chunk.content}\n`;
}

/** The prompt names at most three reasons: enough to say why, without paying for a list. */
export function shortReasons(reasons: readonly string[]): string {
  return reasons.length <= 3
    ? reasons.join('; ')
    : `${reasons.slice(0, 3).join('; ')}; and ${reasons.length - 3} more`;
}

/** One part of a file's diff; a file too large for one prompt is split into several. */
export interface DiffPart {
  file: ChangedFile;
  hunks: DiffHunk[];
  part: number;
  parts: number;
}

export function renderDiffHeader({ file, part, parts }: DiffPart): string {
  const renamed = file.previousPath
    ? `, renamed from ${file.previousPath}`
    : '';
  const split = parts > 1 ? `, part ${part} of ${parts}` : '';
  return `=== ${file.path} (${file.status}${renamed}${split}) ===\n`;
}

export function renderHunk(hunk: DiffHunk, lines = hunk.lines): string {
  const section = hunk.section ? ` ${hunk.section}` : '';
  const head = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${section}\n`;
  return head + lines.map(renderDiffLine).join('');
}

const MARK = { add: '+', del: '-', context: ' ' } as const;

export function renderDiffLine(line: DiffHunk['lines'][number]): string {
  const number = line.newLine === null ? '' : String(line.newLine);
  return `${number.padStart(5)} ${MARK[line.type]} ${line.text}\n`;
}

export function renderPrompt(
  context: readonly RankedChunk[],
  changed: readonly RankedChunk[],
  diff: string,
): string {
  const sections: string[] = [];
  if (context.length > 0)
    sections.push(
      `<context>\n${CONTEXT_INTRO}\n\n${context.map(renderChunk).join('\n')}</context>`,
    );
  if (changed.length > 0)
    sections.push(
      `<changed_code>\n${CHANGED_INTRO}\n\n${changed.map(renderChunk).join('\n')}</changed_code>`,
    );
  sections.push(`<diff>\n${DIFF_INTRO}\n\n${diff}</diff>`);
  return sections.join('\n\n') + '\n';
}
