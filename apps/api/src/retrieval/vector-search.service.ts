import { Injectable } from '@nestjs/common';
import { toPgVector } from '../indexing/embedding/model';
import { PrismaService } from '../prisma/prisma.service';
import type { ExcludedRange, SimilarChunk } from './context.types';

/**
 * Candidates the HNSW search keeps while walking the graph. Higher = better recall,
 * slower, and a higher estimated cost. Measured on ky + got (4,800 vectors, Day 14):
 * recall@10 against exact search was 1.000 already at 10 and 40, while at 100 Postgres
 * judged the index too expensive and switched to a sequential scan. 40 is pgvector's
 * default; raise it only after measuring recall drop on a bigger index.
 */
export const HNSW_EF_SEARCH = 40;

/**
 * Settings for one query, applied with SET LOCAL so they last only for its transaction.
 *
 * iterative_scan: an HNSW scan returns its ef_search best candidates from the *whole*
 * table, and the WHERE (this repo, not these files) is applied afterwards. With many
 * repos indexed, most candidates belong to other repos, so the query returns fewer than
 * k rows, or none. relaxed_order makes pgvector keep scanning until enough rows pass the
 * filter (pgvector ≥ 0.8). "Relaxed": rows may come back slightly out of order, so the
 * outer query sorts them again.
 */
const SCAN_SETTINGS = [
  `SET LOCAL hnsw.ef_search = ${HNSW_EF_SEARCH}`,
  `SET LOCAL hnsw.iterative_scan = relaxed_order`,
] as const;

/**
 * Chunks shorter than this are left out of similarity results. A one-line type alias
 * embeds as little more than its `file:` header, which sits close to everything: on ky,
 * 4-line aliases like `KyResponse` were the top match for every source hunk (Day 14).
 * 71 of ky's 1,407 chunks are this short.
 */
export const MIN_SIMILAR_CHUNK_CHARS = 120;

interface Row extends Omit<SimilarChunk, 'distance' | 'source'> {
  distance: number;
}

/** Nearest indexed chunks by embedding (Day 14). */
@Injectable()
export class VectorSearch {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * `exclude` drops the index's copy of the code being changed (it would be the nearest
   * match to itself) while keeping the rest of a changed file: the other methods of the
   * class being edited are often the most useful neighbours.
   */
  async similarChunks(
    repoId: string,
    embedding: readonly number[],
    k: number,
    exclude: readonly ExcludedRange[] = [],
  ): Promise<SimilarChunk[]> {
    const vector = toPgVector(embedding);
    const [, , rows] = await this.prisma.$transaction([
      this.prisma.$executeRawUnsafe(SCAN_SETTINGS[0]),
      this.prisma.$executeRawUnsafe(SCAN_SETTINGS[1]),
      this.prisma.$queryRaw<Row[]>`
        WITH nearest AS MATERIALIZED (
          SELECT f.file_path AS "filePath", c.start_line AS "startLine", c.end_line AS "endLine",
                 c.symbol_name AS "symbolName", c.kind::text AS kind, c.content,
                 c.embedding <=> ${vector}::vector AS distance
          FROM code_chunks c JOIN source_files f ON f.id = c.file_id
          WHERE c.repo_id = ${repoId}::uuid
            AND c.embedding IS NOT NULL
            AND length(c.content) >= ${MIN_SIMILAR_CHUNK_CHARS}
            AND NOT EXISTS (
              SELECT 1 FROM unnest(${exclude.map((r) => r.filePath)}::text[], ${exclude.map((r) => r.startLine)}::int[], ${exclude.map((r) => r.endLine)}::int[])
                AS x(path, start_line, end_line)
              WHERE x.path = f.file_path AND c.start_line <= x.end_line AND c.end_line >= x.start_line
            )
          ORDER BY c.embedding <=> ${vector}::vector
          LIMIT ${k}
        )
        SELECT * FROM nearest ORDER BY distance`,
    ]);
    return rows.map((row) => ({
      ...row,
      distance: Number(row.distance),
      source: 'index' as const,
    }));
  }
}
