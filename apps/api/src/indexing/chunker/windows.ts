import { ChunkKind } from "@prisma/client";
import { CHUNK_OVERLAP_LINES, MAX_CHUNK_CHARS } from "./chunker.config";

export interface LineRange {
    startLine: number;
    endLine: number;
}

export interface Window extends LineRange {
    content: string;
}

export interface Chunk extends Window {
    symbolName: string | null;
    kind: ChunkKind;
}

/**
 * How chunk size is measured. Production counts the embedding model's tokens;
 * tests and tools without a tokenizer count characters.
 */
export interface SizeBudget {
    /** The largest a chunk may be, in `measure` units. */
    max: number;
    /**
     * The size of one line of text. Must never exceed `text.length`: a unit is at least
     * one character. That is what lets an over-long line be cut into `max`-character
     * pieces that are each guaranteed to fit.
     */
    measure: (text: string) => number;
    /** What the newline between two lines costs: 1 character, but 0 tokens. */
    newlineCost: number;
}

export const CHAR_BUDGET: SizeBudget = {
    max: MAX_CHUNK_CHARS,
    measure: (text) => text.length,
    newlineCost: 1,
};

export interface WindowOptions {
    budget?: SizeBudget;
    overlapLines?: number;
}

/** The size of lines startLine..endLine (1-based, inclusive) joined with newlines. */
export function measureRange(lines: readonly string[], { startLine, endLine }: LineRange, budget: SizeBudget): number {
    let size = Math.max(0, endLine - startLine) * budget.newlineCost;
    for (let line = startLine; line <= endLine; line++) {
        size += budget.measure(lines[line - 1] ?? "");
    }
    return size;
}

export function splitIntoLines(text: string): string[] {
    return text.split(/\r?\n/);
}

function isBlank(line: string): boolean {
    return line.trim() === "";
}

/** False for text that is only whitespace and punctuation, like a class's leftover `}`. */
export function hasRealContent(text: string): boolean {
    return /[A-Za-z0-9]/.test(text);
}

/**
 * How full to make the window that starts at `start`. Filling every window to the max
 * leaves whatever is left over in a last window that can be one or two lines long: a weak
 * embedding with no context. So if the remaining lines need n more windows, aim for an
 * even 1/n of them each (plus the overlap lines the next windows repeat). Recomputed for
 * every window, so an earlier window that overshot by a line is corrected for later.
 */
function evenTarget(remaining: number, remainingLines: number, budget: SizeBudget, overlapLines: number): number {
    if (remaining <= budget.max) return budget.max;

    const windowCount = Math.ceil(remaining / budget.max);
    const repeated = (windowCount - 1) * overlapLines * (remaining / remainingLines);
    return Math.min(budget.max, Math.ceil((remaining + repeated) / windowCount));
}

export function splitIntoWindows(lines: readonly string[], firstLineNumber = 1, options: WindowOptions = {}): Window[] {
    const { budget = CHAR_BUDGET, overlapLines = CHUNK_OVERLAP_LINES } = options;
    const maxSize = budget.max;

    if (!(maxSize > 0)) {
        throw new RangeError(`budget.max must be positive, got ${maxSize}`);
    }
    if (!Number.isInteger(overlapLines) || overlapLines < 0) {
        throw new RangeError(`overlapLines must be a whole number ≥ 0, got ${overlapLines}`);
    }

    // Measure each line once: with a tokenizer, measuring is the expensive part.
    const sizes = lines.map((line) => budget.measure(line));

    // remainingSize[i]: the size of lines i..end joined, for evenTarget.
    const remainingSize = new Array<number>(lines.length + 1).fill(0);
    for (let i = lines.length - 1; i >= 0; i--) {
        const newline = i < lines.length - 1 ? budget.newlineCost : 0;
        remainingSize[i] = remainingSize[i + 1] + sizes[i] + newline;
    }

    const windows: Window[] = [];
    let start = 0;

    while (start < lines.length) {
        if (sizes[start] > maxSize) {
            // Last resort for minified code: cut the line into pieces of maxSize
            // characters, which fit because a unit is never smaller than a character.
            // All pieces point at the same line number.
            const line = lines[start];
            for (let offset = 0; offset < line.length; offset += maxSize) {
                windows.push({
                    startLine: firstLineNumber + start,
                    endLine: firstLineNumber + start,
                    content: line.slice(offset, offset + maxSize),
                });
            }
            start++;
            continue;
        }

        const target = evenTarget(remainingSize[start], lines.length - start, budget, overlapLines);
        let end = start;
        let size = 0;

        while (end < lines.length) {
            const isFirstLine = end === start;
            const cost = sizes[end] + (isFirstLine ? 0 : budget.newlineCost);
            if (isFirstLine || (size < target && size + cost <= maxSize)) {
                size += cost;
                end++;
            } else {
                break;
            }
        }

        windows.push({
            startLine: firstLineNumber + start,
            endLine: firstLineNumber + end - 1,
            content: lines.slice(start, end).join("\n")
        });

        if (end >= lines.length) break;

        const nextLineSize = sizes[end];
        let nextStart = end;
        let overlapSize = 0;
        let currentOverlapLines = 0;

        while (currentOverlapLines < overlapLines && nextStart - 1 > start) {
            const cost = sizes[nextStart - 1] + budget.newlineCost;
            if (overlapSize + cost + nextLineSize > maxSize) break;
            overlapSize += cost;
            nextStart--;
            currentOverlapLines++;
        }

        start = nextStart;

    }

    return windows;

}

export function findUncoveredRanges(
  lines: readonly string[],
  covered: readonly LineRange[],
): LineRange[] {
  const isCovered = new Array<boolean>(lines.length).fill(false);

  for (const { startLine, endLine } of covered) {
    for (let line = Math.max(1, startLine); line <= Math.min(endLine, lines.length); line++) {
      isCovered[line - 1] = true;
    }
  }

  const ranges: LineRange[] = [];
  let i = 0;

  while (i < lines.length) {
    if (isCovered[i]) {
      i++;
      continue;
    }

    let runEnd = i;
    while (runEnd < lines.length && !isCovered[runEnd]) runEnd++;

    let first = i;
    let last = runEnd - 1;
    while (first <= last && isBlank(lines[first])) first++;
    while (last >= first && isBlank(lines[last])) last--;

    if (first <= last) {
      ranges.push({ startLine: first + 1, endLine: last + 1 });
    }

    i = runEnd;
  }

  return ranges;
}

export function chunkRange(
  fileLines: readonly string[],
  range: LineRange,
  symbolName: string | null,
  kind: ChunkKind,
  options?: WindowOptions,
): Chunk[] {
  const slice = fileLines.slice(range.startLine - 1, range.endLine);
 
  return splitIntoWindows(slice, range.startLine, options)
    .filter((window) => window.content.trim() !== "")
    .map((window) => ({ ...window, symbolName, kind }));
}
 
/**
 * WINDOW chunks for every line not covered by a definition. Windows with no
 * letters or digits are dropped: a near-empty embedding matches every query.
 */
export function chunkUncovered(
  fileLines: readonly string[],
  definitions: readonly LineRange[],
  options?: WindowOptions,
): Chunk[] {
  return findUncoveredRanges(fileLines, definitions)
    .flatMap((range) => chunkRange(fileLines, range, null, ChunkKind.WINDOW, options))
    .filter((chunk) => hasRealContent(chunk.content));
}
 
/** For files with no grammar (.go, .rs, .md, .json…): window the whole file. */
export function chunkWholeFile(source: string, options?: WindowOptions): Chunk[] {
  return chunkUncovered(splitIntoLines(source), [], options);
}
 