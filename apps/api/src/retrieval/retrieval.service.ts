import { Injectable, Logger } from '@nestjs/common';
import { GithubClient } from '../github/github.client';
import { chunkFile, type FileChunk } from '../indexing/chunker/chunker';
import { MAX_CHUNK_TOKENS } from '../indexing/chunker/chunker.config';
import {
  embedPassages,
  tokenBudget,
  tokenCounter,
} from '../indexing/embedding/model';
import type { ChangedFile } from '../reviews/diff/changed-files';
import {
  changedChunks,
  deletedText,
  mentions,
  removedSymbolNames,
  type ChangedChunk,
} from './changed-symbols';
import type {
  ContextChunk,
  ExcludedRange,
  HunkNeighbours,
  PullRequestContext,
  SymbolCallers,
  SymbolDefinitions,
} from './context.types';
import {
  bareName,
  CALLERS_PER_SYMBOL,
  DEFINITIONS_PER_SYMBOL,
  GraphRetrieval,
  isTestPath,
} from './graph-retrieval.service';
import { hunkQueries } from './hunk-text';
import { VectorSearch } from './vector-search.service';

/** Caps per review, so one huge PR can't turn into hundreds of queries. */
export const MAX_SYMBOLS_FOR_CALLERS = 20;
export const MAX_SYMBOLS_FOR_DEFINITIONS = 30;
export const MAX_HUNKS_FOR_SEARCH = 20;
export const SIMILAR_PER_HUNK = 3;
const FETCH_CONCURRENCY = 5;

/** Names every class or module has: looking them up returns noise, not context. */
const IGNORED_SYMBOLS = new Set(['constructor', '__init__', 'default', 'main']);

export interface PullRequestRef {
  repoId: string;
  owner: string;
  name: string;
  headSha: string;
  files: readonly ChangedFile[];
  /** Installation token; omit for public repos in dev tools (anonymous, 60 requests/hour). */
  token?: string;
}

interface HeadFile {
  file: ChangedFile;
  chunks: FileChunk[];
  changed: ChangedChunk[];
}

function fromHead(chunk: FileChunk): ContextChunk {
  const { filePath, startLine, endLine, symbolName, kind, content } = chunk;
  return {
    filePath,
    startLine,
    endLine,
    symbolName,
    kind,
    content,
    source: 'pull_request',
  };
}

const isSameChunk = (a: FileChunk, b: FileChunk) =>
  a.filePath === b.filePath &&
  a.startLine === b.startLine &&
  a.endLine === b.endLine;

/**
 * What a reviewer needs to see around a PR's diff (Days 13–14):
 *
 *   changed      the head version's chunks the diff touches, named by symbol
 *   removed      symbols the base version defined and the head no longer does
 *   callers      who uses each changed or removed symbol: what a signature change breaks
 *   definitions  what the changed code calls: what it relies on
 *   similar      indexed code that looks like each hunk: conventions, near-duplicates
 *
 * The PR's own head code comes first everywhere: the index only has the default branch,
 * which doesn't contain new code yet. So a brand-new function still gets definitions,
 * from its own references found by chunking the head file.
 */
@Injectable()
export class RetrievalService {
  private readonly logger = new Logger(RetrievalService.name);

  constructor(
    private readonly github: GithubClient,
    private readonly graph: GraphRetrieval,
    private readonly vectors: VectorSearch,
  ) {}

  async forPullRequest(pr: PullRequestRef): Promise<PullRequestContext> {
    const reviewed = pr.files.filter((f) => f.notReviewed === null);
    // Every path the PR touches, old names included: the index has a stale copy of each.
    const prPaths = [
      ...new Set(
        pr.files.flatMap((f) =>
          f.previousPath ? [f.path, f.previousPath] : [f.path],
        ),
      ),
    ];

    const head = await this.headFiles(pr, reviewed);
    const headChunks = head.flatMap((h) => h.chunks);
    const changed = head.flatMap((h) => h.changed);

    const removedSymbols = await this.removedSymbols(pr, head);

    const changedNames = changed
      .map((c) => c.symbolName)
      .filter((n): n is string => n !== null);
    const callerTargets = unique(
      [...changedNames, ...removedSymbols.map((r) => r.symbol)].map(bareName),
    )
      .filter((name) => !IGNORED_SYMBOLS.has(name))
      .slice(0, MAX_SYMBOLS_FOR_CALLERS);

    const definedByChange = new Set(changedNames.map(bareName));
    const definitionTargets = unique(
      changed.flatMap((c) => c.referencedSymbols),
    )
      .filter(
        (name) => !definedByChange.has(name) && !IGNORED_SYMBOLS.has(name),
      )
      .slice(0, MAX_SYMBOLS_FOR_DEFINITIONS);
    // Names used only by changed tests may be defined in tests; names source code uses may not.
    const usedBySource = new Set(
      changed
        .filter((c) => !isTestPath(c.filePath))
        .flatMap((c) => c.referencedSymbols),
    );

    const [callers, definitions, similar] = await Promise.all([
      this.callers(pr, callerTargets, headChunks, changed, prPaths),
      this.definitions(
        pr,
        definitionTargets,
        usedBySource,
        headChunks,
        prPaths,
      ),
      this.similar(pr),
    ]);

    return {
      changed: changed.map((c) => ({
        ...fromHead(c),
        addedLines: c.addedLines,
        referencedSymbols: c.referencedSymbols,
      })),
      removedSymbols,
      callers,
      definitions,
      similar,
    };
  }

  /** Each reviewed file at the PR's head, chunked like the index chunks it. */
  private async headFiles(
    pr: PullRequestRef,
    reviewed: readonly ChangedFile[],
  ): Promise<HeadFile[]> {
    const budget = await tokenBudget();
    const result: HeadFile[] = [];
    for (let i = 0; i < reviewed.length; i += FETCH_CONCURRENCY) {
      const batch = reviewed.slice(i, i + FETCH_CONCURRENCY);
      const loaded = await Promise.all(
        batch.map(async (file) => {
          const source = await this.github.getFileContent(
            pr.owner,
            pr.name,
            file.path,
            pr.headSha,
            pr.token,
          );
          if (source === null) {
            this.logger.warn(
              `${file.path} is missing at ${pr.headSha.slice(0, 7)}; skipped`,
            );
            return null;
          }
          const chunks = await chunkFile(file.path, source, { budget });
          return { file, chunks, changed: changedChunks(file, chunks) };
        }),
      );
      result.push(...loaded.filter((h): h is HeadFile => h !== null));
    }
    return result;
  }

  /** Names defined in the base version (from the index) that the head no longer has, plus everything in deleted files. */
  private async removedSymbols(
    pr: PullRequestRef,
    head: readonly HeadFile[],
  ): Promise<{ filePath: string; symbol: string }[]> {
    const deleted = pr.files.filter(
      (f) => f.status === 'removed' && f.notReviewed !== 'generated',
    );
    const basePath = (f: ChangedFile) => f.previousPath ?? f.path;
    const base = await this.graph.indexedSymbolsByPath(pr.repoId, [
      ...head.map((h) => basePath(h.file)),
      ...deleted.map((f) => f.path),
    ]);

    return [
      ...head.flatMap((h) =>
        removedSymbolNames(
          base.get(basePath(h.file)) ?? [],
          h.chunks,
          deletedText(h.file),
        ).map((symbol) => ({ filePath: basePath(h.file), symbol })),
      ),
      // A deleted file's patch is all deleted lines; without one (too large), trust the index.
      ...deleted.flatMap((f) =>
        (base.get(f.path) ?? [])
          .filter(
            (symbol) =>
              f.hunks.length === 0 || mentions(deletedText(f), symbol),
          )
          .map((symbol) => ({ filePath: f.path, symbol })),
      ),
    ];
  }

  /** Callers in the PR's own files first (head version, outside the changed chunks), then the index. */
  private async callers(
    pr: PullRequestRef,
    targets: readonly string[],
    headChunks: readonly FileChunk[],
    changed: readonly FileChunk[],
    prPaths: readonly string[],
  ): Promise<SymbolCallers[]> {
    const indexed = await this.graph.callersOf(pr.repoId, targets, prPaths);
    return indexed.map(({ symbol, total, chunks }) => {
      const users = headChunks.filter((c) =>
        c.referencedSymbols.includes(symbol),
      );
      const inDiff = users.filter((c) =>
        changed.some((x) => isSameChunk(x, c)),
      ).length;
      const local = users
        .filter((c) => !changed.some((x) => isSameChunk(x, c)))
        .map(fromHead);
      // One ordering for both sources: source before tests, the PR's own code first within each.
      const all = [...local, ...chunks].sort(
        (a, b) =>
          Number(isTestPath(a.filePath)) - Number(isTestPath(b.filePath)),
      );
      return {
        symbol,
        total: total + local.length + inDiff,
        inDiff,
        chunks: all.slice(0, CALLERS_PER_SYMBOL),
      };
    });
  }

  /** Definitions in the PR's head version win: the index may hold an older one, or none at all. */
  private async definitions(
    pr: PullRequestRef,
    targets: readonly string[],
    usedBySource: ReadonlySet<string>,
    headChunks: readonly FileChunk[],
    prPaths: readonly string[],
  ): Promise<SymbolDefinitions[]> {
    const local = new Map<string, ContextChunk[]>();
    for (const name of targets) {
      const found = headChunks.filter(
        (c) =>
          c.symbolName !== null &&
          bareName(c.symbolName) === name &&
          !(usedBySource.has(name) && isTestPath(c.filePath)),
      );
      if (found.length > 0)
        local.set(name, found.slice(0, DEFINITIONS_PER_SYMBOL).map(fromHead));
    }
    const remaining = targets.filter((t) => !local.has(t));
    const [forSource, forTests] = await Promise.all([
      this.graph.definitionsOf(
        pr.repoId,
        remaining.filter((t) => usedBySource.has(t)),
        prPaths,
        { includeTests: false },
      ),
      this.graph.definitionsOf(
        pr.repoId,
        remaining.filter((t) => !usedBySource.has(t)),
        prPaths,
      ),
    ]);
    return [
      ...[...local].map(([symbol, chunks]) => ({ symbol, chunks })),
      ...forSource,
      ...forTests,
    ];
  }

  /** Day 14: for each changed hunk, the indexed chunks closest to it in embedding space. */
  private async similar(pr: PullRequestRef): Promise<HunkNeighbours[]> {
    const countTokens = await tokenCounter();
    const queries = hunkQueries(
      pr.files,
      countTokens,
      MAX_CHUNK_TOKENS,
      MAX_HUNKS_FOR_SEARCH,
    );
    if (queries.length === 0) return [];

    const vectors = await embedPassages(queries.map((q) => q.text));
    const exclude = excludedRanges(pr.files);
    return Promise.all(
      queries.map(async (query, i) => ({
        filePath: query.filePath,
        newStart: query.newStart,
        chunks: await this.vectors.similarChunks(
          pr.repoId,
          vectors[i],
          SIMILAR_PER_HUNK,
          exclude,
        ),
      })),
    );
  }
}

/**
 * The parts of the index that hold the code this PR changes: the old side of every hunk
 * (the index is the default branch, so old line numbers apply), and all of a deleted file.
 */
export function excludedRanges(files: readonly ChangedFile[]): ExcludedRange[] {
  return files.flatMap((file) => {
    const filePath = file.previousPath ?? file.path;
    if (file.status === 'removed' || file.hunks.length === 0)
      return [{ filePath, startLine: 1, endLine: 2 ** 31 - 1 }];
    return file.hunks.map((h) => ({
      filePath,
      startLine: h.oldStart,
      endLine: h.oldStart + Math.max(h.oldLines, 1) - 1,
    }));
  });
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** One log line's worth. */
export function describeContext(context: PullRequestContext): string {
  const callers = context.callers.reduce((n, c) => n + c.chunks.length, 0);
  const definitions = context.definitions.reduce(
    (n, d) => n + d.chunks.length,
    0,
  );
  const similar = context.similar.reduce((n, s) => n + s.chunks.length, 0);
  return (
    `${context.changed.length} changed chunks, ${context.removedSymbols.length} removed symbols, ` +
    `${callers} callers of ${context.callers.length} symbols, ${definitions} definitions, ${similar} similar chunks`
  );
}
