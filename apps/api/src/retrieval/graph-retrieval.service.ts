import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type {
  ContextChunk,
  SymbolCallers,
  SymbolDefinitions,
} from './context.types';

/** Callers and definitions returned per symbol. Enough to see a pattern, cheap to send. */
export const CALLERS_PER_SYMBOL = 5;
export const DEFINITIONS_PER_SYMBOL = 2;

/** Tests come after source when callers are cut to the first few (the Day 6 finding). */
export const TEST_PATH_PATTERN =
  '(^|/)(test|tests|__tests__|spec|specs)/|\\.(test|spec)\\.[a-z]+$';
const TEST_PATH = new RegExp(TEST_PATH_PATTERN);

export function isTestPath(filePath: string): boolean {
  return TEST_PATH.test(filePath);
}

/** `Ky._retry` → `_retry`: the name code uses to call it. */
export function bareName(symbolName: string): string {
  return symbolName.slice(symbolName.lastIndexOf('.') + 1);
}

interface Row {
  symbol: string;
  filePath: string;
  startLine: number;
  endLine: number;
  symbolName: string | null;
  kind: string;
  content: string;
  total: bigint;
}

function toChunk(row: Row): ContextChunk {
  const { filePath, startLine, endLine, symbolName, kind, content } = row;
  return {
    filePath,
    startLine,
    endLine,
    symbolName,
    kind,
    content,
    source: 'index',
  };
}

function group(rows: Row[], symbols: readonly string[]): Map<string, Row[]> {
  const bySymbol = new Map<string, Row[]>(symbols.map((s) => [s, []]));
  for (const row of rows) bySymbol.get(row.symbol)?.push(row);
  return bySymbol;
}

/**
 * The code graph in the index (Day 13). Edges are names, not resolved types: "chunk X
 * uses a symbol called `foo`" (referenced_symbols, Day 4) and "chunk Y defines `foo`"
 * (symbol_name). Cheap and language-agnostic; two unrelated `foo`s look like one, which
 * is why results are capped per symbol.
 *
 * Paths of files the PR changes are excluded: the index holds their old version, and the
 * caller passes in their head version instead.
 */
@Injectable()
export class GraphRetrieval {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Chunks that use each symbol, through the GIN index on referenced_symbols (`@>`).
   * LATERAL runs the inner query once per symbol, so each gets its own LIMIT; count(*)
   * OVER () is computed before the LIMIT, so it's the full number of callers.
   */
  async callersOf(
    repoId: string,
    symbols: readonly string[],
    excludePaths: readonly string[],
    limit = CALLERS_PER_SYMBOL,
  ): Promise<SymbolCallers[]> {
    if (symbols.length === 0) return [];
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT s.symbol, hit.*
      FROM unnest(${symbols}::text[]) AS s(symbol)
      CROSS JOIN LATERAL (
        SELECT f.file_path AS "filePath", c.start_line AS "startLine", c.end_line AS "endLine",
               c.symbol_name AS "symbolName", c.kind::text AS kind, c.content,
               count(*) OVER () AS total
        FROM code_chunks c JOIN source_files f ON f.id = c.file_id
        WHERE c.repo_id = ${repoId}::uuid
          AND c.referenced_symbols @> ARRAY[s.symbol]
          AND NOT (f.file_path = ANY(${excludePaths}::text[]))
        ORDER BY f.file_path ~ ${TEST_PATH_PATTERN}, f.file_path, c.start_line
        LIMIT ${limit}
      ) AS hit`;

    return [...group(rows, symbols)].map(([symbol, hits]) => ({
      symbol,
      total: hits.length > 0 ? Number(hits[0].total) : 0,
      inDiff: 0,
      chunks: hits.map(toChunk),
    }));
  }

  /**
   * Where each symbol is defined. Methods are stored qualified (`Ky._retry`) but used
   * bare (`this._retry()`), so a name matches `symbol_name` exactly or as its last
   * segment. Exact matches come first. right() rather than LIKE: `_` is a LIKE wildcard,
   * and names like `_retry` are common.
   *
   * The suffix match can't use the (repo_id, symbol_name) index, so this reads the repo's
   * named chunks once (one query for all symbols, ranked with row_number()).
   */
  async definitionsOf(
    repoId: string,
    symbols: readonly string[],
    excludePaths: readonly string[],
    {
      includeTests = true,
      limit = DEFINITIONS_PER_SYMBOL,
    }: { includeTests?: boolean; limit?: number } = {},
  ): Promise<SymbolDefinitions[]> {
    if (symbols.length === 0) return [];
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT * FROM (
        SELECT s.symbol, f.file_path AS "filePath", c.start_line AS "startLine", c.end_line AS "endLine",
               c.symbol_name AS "symbolName", c.kind::text AS kind, c.content, 0::bigint AS total,
               row_number() OVER (
                 PARTITION BY s.symbol
                 ORDER BY c.symbol_name <> s.symbol, f.file_path ~ ${TEST_PATH_PATTERN}, f.file_path, c.start_line
               ) AS rank
        FROM code_chunks c
        JOIN source_files f ON f.id = c.file_id
        JOIN unnest(${symbols}::text[]) AS s(symbol)
          ON c.symbol_name = s.symbol OR right(c.symbol_name, length(s.symbol) + 1) = '.' || s.symbol
        WHERE c.repo_id = ${repoId}::uuid
          AND c.symbol_name IS NOT NULL
          AND NOT (f.file_path = ANY(${excludePaths}::text[]))
          -- Source code calls source: a test helper that happens to share the name isn't its definition.
          AND (${includeTests} OR NOT f.file_path ~ ${TEST_PATH_PATTERN})
      ) ranked
      WHERE rank <= ${limit}
      ORDER BY symbol, rank`;

    return [...group(rows, symbols)]
      .filter(([, hits]) => hits.length > 0)
      .map(([symbol, hits]) => ({ symbol, chunks: hits.map(toChunk) }));
  }

  /** Symbol names the index has for these files: the base version's definitions. */
  async indexedSymbolsByPath(
    repoId: string,
    paths: readonly string[],
  ): Promise<Map<string, string[]>> {
    if (paths.length === 0) return new Map();
    const rows = await this.prisma.$queryRaw<
      { filePath: string; symbols: string[] }[]
    >`
      SELECT f.file_path AS "filePath", array_agg(DISTINCT c.symbol_name) AS symbols
      FROM code_chunks c JOIN source_files f ON f.id = c.file_id
      WHERE c.repo_id = ${repoId}::uuid AND f.file_path = ANY(${paths}::text[]) AND c.symbol_name IS NOT NULL
      GROUP BY f.file_path`;
    return new Map(rows.map((row) => [row.filePath, row.symbols]));
  }
}
