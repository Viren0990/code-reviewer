import type { ChangedFile } from '../reviews/diff/changed-files';
import type { DiffHunk } from '../reviews/diff/patch';
import type { PullRequestContext } from '../retrieval/context.types';
import {
  chunkLabel,
  fileKind,
  fuse,
  mergeOverlaps,
  toCandidates,
  type RankedChunk,
} from './fusion';
import {
  CHANGED_CODE_SHARE,
  DIFF_SHARE,
  DIFF_SHOWS_ENOUGH,
  INSTRUCTIONS_RESERVE_TOKENS,
  REVIEW_INPUT_TOKENS,
} from './review-context.config';
import {
  CHANGED_INTRO,
  CONTEXT_INTRO,
  renderChunk,
  renderDiffHeader,
  renderDiffLine,
  renderHunk,
  renderPrompt,
  type DiffPart,
} from './render';

export type CountTokens = (text: string) => number;

export interface BuildOptions {
  /** Default REVIEW_INPUT_TOKENS. */
  inputTokens?: number;
  /** Turn the test/docs prior off, to measure what it does. Default true. */
  usePrior?: boolean;
}

export interface IncludedChunk {
  label: string;
  section: 'context' | 'changed_code';
  score: number;
  tokens: number;
  reasons: string[];
  kind: ReturnType<typeof fileKind>;
}

export interface DroppedChunk {
  label: string;
  score: number;
  tokens: number;
  reasons: string[];
  why: string;
}

export interface OmittedLines {
  filePath: string;
  /** First new-side line of the hunk that was cut. */
  newStart: number;
  lines: number;
}

/** One model call's input. A PR whose diff doesn't fit one prompt is reviewed in several. */
export interface ReviewBatch {
  files: string[];
  prompt: string;
  tokens: { diff: number; changedCode: number; context: number; total: number };
  included: IncludedChunk[];
  dropped: DroppedChunk[];
  omitted: OmittedLines[];
}

export interface ReviewContext {
  budget: { input: number; available: number; diff: number };
  batches: ReviewBatch[];
}

/**
 * Turns what was retrieved into prompts that fit the budget (Day 15):
 *
 *   1. budget   input − instructions reserve = available; the diff may use DIFF_SHARE of it
 *   2. batches  diffs packed into as few prompts as fit (source files first); a file too big
 *               for one prompt is split by hunks, a hunk too big is cut, and what's cut is recorded
 *   3. per batch:
 *      changed code   the changed functions in full, most-changed first, while they fit
 *      context        callers, definitions and similar code anchored to the batch's files,
 *                     fused (weighted RRF + file-kind prior), overlaps merged, then added
 *                     best-first while they fit; everything left out is recorded with why
 *
 * Deterministic: the same PR and index give the same prompts.
 */
export function buildReviewContext(
  files: readonly ChangedFile[],
  context: PullRequestContext,
  count: CountTokens,
  options: BuildOptions = {},
): ReviewContext {
  const input = options.inputTokens ?? REVIEW_INPUT_TOKENS;
  const available = input - INSTRUCTIONS_RESERVE_TOKENS;
  const diffBudget = Math.floor(available * DIFF_SHARE);
  const reviewed = files.filter((f) => f.notReviewed === null);

  const candidates = toCandidates(context);
  const batches = packDiffs(reviewed, diffBudget, count).map((parts) => {
    const paths = [...new Set(parts.map((p) => p.file.path))];
    const ranges = parts.flatMap((p) =>
      p.hunks.map((h) => ({
        path: p.file.path,
        start: h.newStart,
        end: h.newStart + Math.max(h.newLines, 1) - 1,
      })),
    );

    // The changed functions whose lines are in this batch's hunks, unless the diff
    // already shows nearly all of them (new code, mostly): repeating it buys nothing.
    const visible = visibleLines(parts);
    const skipped: DroppedChunk[] = [];
    const changed: RankedChunk[] = context.changed
      .filter((c) =>
        ranges.some(
          (r) =>
            r.path === c.filePath &&
            r.start <= c.endLine &&
            c.startLine <= r.end,
        ),
      )
      .filter((c) => {
        const shown = shownShare(c, visible);
        if (shown < DIFF_SHOWS_ENOUGH) return true;
        skipped.push({
          label: chunkLabel(c),
          score: Infinity,
          tokens: 0,
          reasons: [`changed by this PR (+${c.addedLines} lines)`],
          why: `the diff already shows ${Math.round(shown * 100)}% of it`,
        });
        return false;
      })
      .sort(
        (a, b) =>
          b.addedLines - a.addedLines ||
          a.filePath.localeCompare(b.filePath) ||
          a.startLine - b.startLine,
      )
      .map((c) => ({
        ...c,
        score: Infinity,
        reasons: [`changed by this PR (+${c.addedLines} lines)`],
        anchorPaths: [c.filePath],
        retrievers: ['changed'],
      }));

    // Context retrieved for this batch's files (or for no file in particular).
    const mine = candidates.filter(
      (c) =>
        c.retriever !== 'changed' &&
        (c.anchorPaths.length === 0 ||
          c.anchorPaths.some((p) => paths.includes(p))),
    );
    const ranked = mergeOverlaps(
      fuse(mine, { usePrior: options.usePrior ?? true }),
      changed,
    );

    const batch = fillBatch(parts, changed, ranked, available, count);
    batch.dropped.unshift(...skipped);
    return batch;
  });

  return { budget: { input, available, diff: diffBudget }, batches };
}

/** New-file line numbers each file's diff in these parts shows (added and context lines). */
function visibleLines(parts: readonly DiffPart[]): Map<string, Set<number>> {
  const visible = new Map<string, Set<number>>();
  for (const { file, hunks } of parts) {
    const lines = visible.get(file.path) ?? new Set<number>();
    for (const hunk of hunks)
      for (const line of hunk.lines)
        if (line.newLine !== null) lines.add(line.newLine);
    visible.set(file.path, lines);
  }
  return visible;
}

function shownShare(
  chunk: { filePath: string; startLine: number; endLine: number },
  visible: Map<string, Set<number>>,
): number {
  const lines = visible.get(chunk.filePath);
  if (!lines) return 0;
  let shown = 0;
  for (let n = chunk.startLine; n <= chunk.endLine; n++)
    if (lines.has(n)) shown++;
  return shown / (chunk.endLine - chunk.startLine + 1);
}

function fillBatch(
  parts: DiffPart[],
  changed: RankedChunk[],
  ranked: RankedChunk[],
  available: number,
  count: CountTokens,
): ReviewBatch {
  const omitted = parts.flatMap(
    (p) => (p as DiffPart & { omitted?: OmittedLines[] }).omitted ?? [],
  );
  const diff = parts.map((p) => renderPart(p)).join('\n');
  const diffTokens = count(renderPrompt([], [], diff));
  // The two section wrappers are paid for up front, whether or not they end up used.
  const wrappers =
    count(`<context>\n${CONTEXT_INTRO}\n\n</context>\n\n`) +
    count(`<changed_code>\n${CHANGED_INTRO}\n\n</changed_code>\n\n`);
  let left = available - diffTokens - wrappers;

  const included: IncludedChunk[] = [];
  const dropped: DroppedChunk[] = [];
  const tokensOf = new Map<RankedChunk, number>();
  const cost = (chunk: RankedChunk) =>
    tokensOf.get(chunk) ??
    tokensOf.set(chunk, count(renderChunk(chunk)) + 1).get(chunk)!; // +1: blank line between blocks
  const take = (
    chunk: RankedChunk,
    section: IncludedChunk['section'],
    limit = left,
  ): boolean => {
    const tokens = cost(chunk);
    if (tokens > limit) return false;
    left -= tokens;
    included.push({
      label: chunkLabel(chunk),
      score: chunk.score,
      tokens,
      reasons: chunk.reasons,
      section,
      kind: fileKind(chunk.filePath),
    });
    return true;
  };

  // Changed code first, but capped: the whole changed function matters most, yet a big
  // PR's changed functions alone could fill the prompt and leave no callers (#848).
  let changedRoom = Math.floor(left * CHANGED_CODE_SHARE);
  const changedIn = changed.filter((c) => {
    if (!take(c, 'changed_code', changedRoom)) return false;
    changedRoom -= cost(c);
    return true;
  });
  const contextIn = ranked.filter((c) => take(c, 'context'));
  // Whatever context didn't use goes to changed code that didn't fit under the cap.
  for (const c of changed)
    if (!changedIn.includes(c) && take(c, 'changed_code')) changedIn.push(c);
  changedIn.sort((a, b) => changed.indexOf(a) - changed.indexOf(b));

  for (const c of [...changed, ...ranked]) {
    if (changedIn.includes(c) || contextIn.includes(c)) continue;
    dropped.push({
      label: chunkLabel(c),
      score: c.score,
      tokens: cost(c),
      reasons: c.reasons,
      why: `needs ${cost(c)} tokens, ${left} left`,
    });
  }

  // Tokens don't add up exactly across block boundaries (a merge can span them): check
  // the real total and drop the weakest context until it fits. Rarely needed.
  let prompt = render(contextIn, changedIn, diff);
  let total = count(prompt);
  while (total > available && contextIn.length > 0) {
    const weakest = contextIn.pop()!; // contextIn is best-first
    const i = included.findIndex(
      (c) => c.label === chunkLabel(weakest) && c.section === 'context',
    );
    const [entry] = included.splice(i, 1);
    dropped.push({
      label: entry.label,
      score: entry.score,
      tokens: entry.tokens,
      reasons: entry.reasons,
      why: 'trimmed to fit the total',
    });
    prompt = render(contextIn, changedIn, diff);
    total = count(prompt);
  }

  const sum = (section: IncludedChunk['section']) =>
    included
      .filter((c) => c.section === section)
      .reduce((n, c) => n + c.tokens, 0);
  return {
    files: [...new Set(parts.map((p) => p.file.path))],
    prompt,
    tokens: {
      diff: diffTokens,
      changedCode: sum('changed_code'),
      context: sum('context'),
      total,
    },
    included,
    dropped,
    omitted,
  };
}

// Context is shown least relevant first (lost in the middle: the end of a prompt, next to
// the question, gets the most attention; the start the next most; the middle the least).
function render(
  context: RankedChunk[],
  changed: RankedChunk[],
  diff: string,
): string {
  return renderPrompt([...context].reverse(), changed, diff);
}

function renderPart(part: DiffPart): string {
  return renderDiffHeader(part) + part.hunks.map((h) => renderHunk(h)).join('');
}

/**
 * Packs file diffs into as few batches as fit `budget` tokens each: first-fit, source
 * files first, then the biggest, so related small files end up together. A file bigger
 * than the budget is split by hunks; a hunk bigger than the budget is cut.
 */
export function packDiffs(
  files: readonly ChangedFile[],
  budget: number,
  count: CountTokens,
): DiffPart[][] {
  // What a batch's diff costs on its own, outside the per-file text.
  const overhead = count(renderPrompt([], [], ''));
  const room = budget - overhead;

  const units = files
    .flatMap((file) => splitFile(file, room, count))
    .map((part) => ({ part, tokens: count(renderPart(part)) + 1 }))
    .sort(
      (a, b) =>
        Number(fileKind(a.part.file.path) !== 'source') -
          Number(fileKind(b.part.file.path) !== 'source') ||
        b.tokens - a.tokens ||
        a.part.file.path.localeCompare(b.part.file.path) ||
        a.part.part - b.part.part,
    );

  const batches: { parts: DiffPart[]; tokens: number }[] = [];
  for (const unit of units) {
    const batch = batches.find((b) => b.tokens + unit.tokens <= room);
    if (batch) {
      batch.parts.push(unit.part);
      batch.tokens += unit.tokens;
    } else {
      batches.push({ parts: [unit.part], tokens: unit.tokens });
    }
  }
  // Within a prompt, files in path order and a split file's parts in order: easier to read.
  return batches.map((b) =>
    b.parts.sort(
      (x, y) => x.file.path.localeCompare(y.file.path) || x.part - y.part,
    ),
  );
}

function splitFile(
  file: ChangedFile,
  room: number,
  count: CountTokens,
): (DiffPart & { omitted?: OmittedLines[] })[] {
  const whole: DiffPart = { file, hunks: file.hunks, part: 1, parts: 1 };
  if (count(renderPart(whole)) + 1 <= room) return [whole];

  const header = count(
    renderDiffHeader({ file, hunks: [], part: 99, parts: 99 }),
  );
  const groups: {
    hunks: DiffHunk[];
    tokens: number;
    omitted: OmittedLines[];
  }[] = [];
  for (const original of file.hunks) {
    const { hunk, omitted } = fitHunk(
      file.path,
      original,
      room - header - 1,
      count,
    );
    const tokens = count(renderHunk(hunk));
    const last = groups.at(-1);
    if (last && header + last.tokens + tokens + 1 <= room) {
      last.hunks.push(hunk);
      last.tokens += tokens;
      last.omitted.push(...omitted);
    } else {
      groups.push({ hunks: [hunk], tokens, omitted: [...omitted] });
    }
  }
  return groups.map((g, i) => ({
    file,
    hunks: g.hunks,
    part: i + 1,
    parts: groups.length,
    omitted: g.omitted,
  }));
}

/** A hunk cut to `room` tokens at a line boundary, with a note saying how much is missing. */
function fitHunk(
  filePath: string,
  hunk: DiffHunk,
  room: number,
  count: CountTokens,
): { hunk: DiffHunk; omitted: OmittedLines[] } {
  if (count(renderHunk(hunk)) <= room) return { hunk, omitted: [] };
  const note = (n: number) =>
    `      … ${n} more lines of this hunk not shown\n`;
  let used = count(renderHunk(hunk, [])) + count(note(hunk.lines.length));
  let kept = 0;
  while (kept < hunk.lines.length) {
    const cost = count(renderDiffLine(hunk.lines[kept]));
    if (used + cost > room) break;
    used += cost;
    kept += 1;
  }
  const missing = hunk.lines.length - kept;
  const lines = [
    ...hunk.lines.slice(0, kept),
    {
      type: 'context' as const,
      text: note(missing).trim(),
      oldLine: null,
      newLine: null,
    },
  ];
  return {
    hunk: { ...hunk, lines },
    omitted: [{ filePath, newStart: hunk.newStart, lines: missing }],
  };
}

/** One line per batch, for logs. */
export function describeReviewContext({
  budget,
  batches,
}: ReviewContext): string {
  const each = batches.map(
    (b, i) =>
      `batch ${i + 1}/${batches.length}: ${b.files.length} files, ${b.tokens.total}/${budget.available} tokens ` +
      `(diff ${b.tokens.diff}, changed code ${b.tokens.changedCode}, context ${b.tokens.context}), ` +
      `${b.included.length} chunks in, ${b.dropped.length} left out${b.omitted.length ? `, ${b.omitted.reduce((n, o) => n + o.lines, 0)} diff lines cut` : ''}`,
  );
  return each.join('; ');
}
