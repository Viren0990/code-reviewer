import { bareName, isTestPath } from '../retrieval/graph-retrieval.service';
import type {
  ContextChunk,
  PullRequestContext,
} from '../retrieval/context.types';
import {
  OTHER_KIND_PRIOR,
  OVERLAP_MERGE_SHARE,
  RETRIEVER_WEIGHT,
  RRF_K,
  SUM_ACROSS_LISTS,
  UNSURE_CALLER_PRIOR,
} from './review-context.config';

export type Retriever = 'changed' | 'caller' | 'definition' | 'similar';

/** One chunk as one retriever returned it: its rank in that retriever's list, and why it's there. */
export interface Candidate {
  chunk: ContextChunk;
  retriever: Retriever;
  /** The list it was ranked in, e.g. `callers:validateAndMerge`. Ranks compare within a list only. */
  list: string;
  /** 1-based. */
  rank: number;
  reason: string;
  /** Multiplies its score: below 1 when the retriever itself isn't sure (a possible name collision). */
  confidence?: number;
  /** The PR files it was retrieved for: decides which batch it belongs to, and its file-kind prior. */
  anchorPaths: string[];
}

export interface RankedChunk extends ContextChunk {
  score: number;
  reasons: string[];
  anchorPaths: string[];
  retrievers: Retriever[];
}

export type FileKind = 'source' | 'test' | 'docs';

export function fileKind(filePath: string): FileKind {
  if (isTestPath(filePath) || /(^|\/)test-d\//.test(filePath)) return 'test';
  if (
    /\.(md|mdx|rst|txt)$/i.test(filePath) ||
    /(^|\/)(docs?|documentation)\//.test(filePath)
  )
    return 'docs';
  return 'source';
}

const label = (c: { filePath: string; startLine: number; endLine: number }) =>
  `${c.filePath}:${c.startLine}-${c.endLine}`;

/** Flattens what Days 13–14 retrieved into ranked lists, each entry knowing why it's there. */
export function toCandidates(context: PullRequestContext): Candidate[] {
  const candidates: Candidate[] = [];

  // Which PR files define each changed or removed symbol, and which use each name.
  const definedIn = new Map<string, Set<string>>();
  const usedIn = new Map<string, Set<string>>();
  const add = (map: Map<string, Set<string>>, key: string, path: string) =>
    map.set(key, (map.get(key) ?? new Set()).add(path));
  for (const c of context.changed) {
    if (c.symbolName) add(definedIn, bareName(c.symbolName), c.filePath);
    for (const name of c.referencedSymbols) add(usedIn, name, c.filePath);
  }
  // Class (or module) of each changed or removed method, by bare name: `Ky.create` → create → Ky.
  const owners = new Map<string, Set<string>>();
  const ownerOf = (symbol: string, path: string) => {
    const dot = symbol.lastIndexOf('.');
    if (dot > 0)
      add(
        owners,
        bareName(symbol),
        `${symbol.slice(0, dot).split('.').pop()}\u0000${path}`,
      );
  };
  for (const c of context.changed)
    if (c.symbolName) ownerOf(c.symbolName, c.filePath);
  for (const r of context.removedSymbols) ownerOf(r.symbol, r.filePath);
  const removed = new Set<string>();
  for (const r of context.removedSymbols) {
    add(definedIn, bareName(r.symbol), r.filePath);
    removed.add(bareName(r.symbol));
  }

  context.changed.forEach((c, i) =>
    candidates.push({
      chunk: c,
      retriever: 'changed',
      list: 'changed',
      rank: i + 1,
      reason: `changed by this PR (+${c.addedLines} lines)`,
      anchorPaths: [c.filePath],
    }),
  );
  for (const { symbol, chunks } of context.callers) {
    const what = removed.has(symbol)
      ? `calls ${symbol}, which this PR removes`
      : `calls ${symbol}, which this PR changes`;
    chunks.forEach((chunk, i) => {
      const unsure = unsureCaller(chunk, owners.get(symbol));
      candidates.push({
        chunk,
        retriever: 'caller',
        list: `callers:${symbol}`,
        rank: i + 1,
        reason: unsure
          ? `${what} (maybe another ${symbol}: it never mentions ${unsure})`
          : what,
        confidence: unsure ? UNSURE_CALLER_PRIOR : 1,
        anchorPaths: [...(definedIn.get(symbol) ?? [])],
      });
    });
  }
  for (const { symbol, chunks } of context.definitions) {
    chunks.forEach((chunk, i) =>
      candidates.push({
        chunk,
        retriever: 'definition',
        list: `definitions:${symbol}`,
        rank: i + 1,
        reason: `defines ${symbol}, which the changed code uses`,
        anchorPaths: [...(usedIn.get(symbol) ?? [])],
      }),
    );
  }
  for (const hunk of context.similar) {
    hunk.chunks.forEach((chunk, i) =>
      candidates.push({
        chunk,
        retriever: 'similar',
        list: `similar:${hunk.filePath}:${hunk.newStart}`,
        rank: i + 1,
        reason: `looks like the change at ${hunk.filePath}:${hunk.newStart} (similarity ${(1 - chunk.distance).toFixed(2)})`,
        anchorPaths: [hunk.filePath],
      }),
    );
  }
  return candidates;
}

/**
 * For a caller of a changed method: the method's class, if the caller neither mentions it
 * nor sits in the class's file (so it may call a same-named method of something else).
 * Null when it looks like a real caller, or the changed symbol isn't a method.
 */
export function unsureCaller(
  chunk: ContextChunk,
  owners: ReadonlySet<string> | undefined,
): string | null {
  if (!owners || owners.size === 0) return null;
  const classes: string[] = [];
  for (const entry of owners) {
    const [owner, path] = entry.split('\u0000');
    if (
      chunk.filePath === path ||
      new RegExp(`\\b${owner.replace(/[$]/g, '\\$&')}\\b`).test(chunk.content)
    )
      return null;
    classes.push(owner);
  }
  return [...new Set(classes)].join(' or ');
}

/**
 * 1 for source; for a test or doc chunk, 1 if it was retrieved for a file of the same
 * kind (similar tests for a test change are right), otherwise a penalty.
 */
export function kindPrior(
  chunk: ContextChunk,
  anchorPaths: readonly string[],
): number {
  const kind = fileKind(chunk.filePath);
  if (kind === 'source' || anchorPaths.some((p) => fileKind(p) === kind))
    return 1;
  return OTHER_KIND_PRIOR[kind];
}

const key = (c: ContextChunk) =>
  `${c.source}|${c.filePath}|${c.startLine}|${c.endLine}`;

/**
 * Weighted reciprocal rank fusion: each list a chunk appears in adds
 * weight × prior / (RRF_K + rank). Uses ranks, not raw scores, so a vector distance and
 * a graph position can be combined, and a chunk several retrievers agree on rises. For a
 * retriever whose lists don't add up (SUM_ACROSS_LISTS), only the chunk's best list counts.
 * `changed` candidates are not fused: they are the code under review, placed first anyway.
 */
export function fuse(
  candidates: readonly Candidate[],
  { usePrior = true } = {},
): RankedChunk[] {
  const byKey = new Map<string, RankedChunk>();
  const best = new Map<string, number>(); // chunk|retriever → its best contribution so far
  for (const c of candidates) {
    if (c.retriever === 'changed') continue;
    const prior = usePrior ? kindPrior(c.chunk, c.anchorPaths) : 1;
    let contribution =
      (RETRIEVER_WEIGHT[c.retriever] * prior * (c.confidence ?? 1)) /
      (RRF_K + c.rank);
    if (!SUM_ACROSS_LISTS[c.retriever]) {
      const seen = best.get(`${key(c.chunk)}|${c.retriever}`) ?? 0;
      best.set(`${key(c.chunk)}|${c.retriever}`, Math.max(seen, contribution));
      contribution = Math.max(contribution - seen, 0);
    }
    const existing = byKey.get(key(c.chunk));
    if (existing) {
      existing.score += contribution;
      addUnique(existing.reasons, c.reason);
      for (const p of c.anchorPaths) addUnique(existing.anchorPaths, p);
      addUnique(existing.retrievers, c.retriever);
    } else {
      byKey.set(key(c.chunk), {
        ...c.chunk,
        score: contribution,
        reasons: [c.reason],
        anchorPaths: [...c.anchorPaths],
        retrievers: [c.retriever],
      });
    }
  }
  return [...byKey.values()].sort(byScore);
}

/** Lines two chunks share, as a share of the shorter one. Different files or versions share none. */
export function overlapShare(a: ContextChunk, b: ContextChunk): number {
  if (a.source !== b.source || a.filePath !== b.filePath) return 0;
  const shared =
    Math.min(a.endLine, b.endLine) - Math.max(a.startLine, b.startLine) + 1;
  if (shared <= 0) return 0;
  return (
    shared / Math.min(a.endLine - a.startLine + 1, b.endLine - b.startLine + 1)
  );
}

const contains = (outer: ContextChunk, inner: ContextChunk) =>
  outer.startLine <= inner.startLine && inner.endLine <= outer.endLine;

/**
 * Merges chunks that are mostly the same lines (split functions and windows overlap by
 * design, and the same code can come from two retrievers as two slightly different
 * chunks). Walks from the best: a later chunk that overlaps a kept one adds its score
 * and reasons to it, and if it contains the kept one entirely, the kept one takes its
 * (longer) range and text. `pinned` chunks (the changed code) absorb overlapping chunks
 * the same way, but are returned separately.
 */
export function mergeOverlaps(
  ranked: readonly RankedChunk[],
  pinned: RankedChunk[] = [],
): RankedChunk[] {
  const kept: RankedChunk[] = [];
  for (const chunk of [...ranked].sort(byScore)) {
    const into = [...pinned, ...kept].find(
      (k) => overlapShare(k, chunk) >= OVERLAP_MERGE_SHARE,
    );
    if (!into) {
      kept.push({
        ...chunk,
        reasons: [...chunk.reasons],
        anchorPaths: [...chunk.anchorPaths],
        retrievers: [...chunk.retrievers],
      });
      continue;
    }
    if (!pinned.includes(into)) into.score += chunk.score;
    for (const r of chunk.reasons) addUnique(into.reasons, r);
    for (const p of chunk.anchorPaths) addUnique(into.anchorPaths, p);
    for (const r of chunk.retrievers) addUnique(into.retrievers, r);
    if (
      !pinned.includes(into) &&
      contains(chunk, into) &&
      !contains(into, chunk)
    ) {
      Object.assign(into, {
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        content: chunk.content,
        symbolName: chunk.symbolName,
        kind: chunk.kind,
      });
    }
  }
  return kept.sort(byScore);
}

function byScore(a: RankedChunk, b: RankedChunk): number {
  return (
    b.score - a.score ||
    a.filePath.localeCompare(b.filePath) ||
    a.startLine - b.startLine
  );
}

function addUnique<T>(list: T[], item: T): void {
  if (!list.includes(item)) list.push(item);
}

export { label as chunkLabel };
