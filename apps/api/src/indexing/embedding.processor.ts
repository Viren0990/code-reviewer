import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { Job } from "bullmq";
import { PrismaService } from "../prisma/prisma.service";
import { EMBEDDING_BATCH_SIZE } from "./embedding/embedding.config";
import { buildEmbeddingText } from "./embedding/embedding-text";
import { embedPassages, tokenCounter, toPgVector } from "./embedding/model";
import { errorMessage } from "./index-failure";
import { IndexRuns } from "./index-runs.service";
import { EMBED_CHUNKS_JOB, EMBEDDING_QUEUE, type FileBatchJobData } from "./indexing-flow";
import type { EmbedChunksResult } from "./indexing.processor";

interface PendingChunk {
    id: string;
    filePath: string;
    symbolName: string | null;
    content: string;
}

/**
 * The `embedding` queue: embed every chunk of a batch of files that has no vector yet.
 * Its own queue so it can be scaled on its own: the model uses all CPU cores for one
 * call, so concurrency 1 per worker process, and more processes for more throughput.
 */
@Processor(EMBEDDING_QUEUE, { concurrency: 1 })
export class EmbeddingProcessor extends WorkerHost {
    private readonly logger = new Logger(EmbeddingProcessor.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly indexRuns: IndexRuns,
    ) {
        super();
    }

    async process(job: Job<FileBatchJobData>): Promise<EmbedChunksResult> {
        if (job.name !== EMBED_CHUNKS_JOB) {
            throw new Error(`Unknown job "${job.name}" on the ${EMBEDDING_QUEUE} queue`);
        }
        const { repositoryId, runId } = job.data;
        try {
            return await this.embedChunks(job);
        } catch (error) {
            this.logger.error(`${job.name} failed for repo ${repositoryId}: ${errorMessage(error)}`, (error as Error)?.stack);
            await this.indexRuns.fail(job, repositoryId, runId, error, "INDEXING");
            throw error;
        }
    }

    /**
     * Idempotent: only chunks with no embedding are selected, and each mini-batch is saved
     * as soon as it is computed, so a retry picks up where the last attempt stopped.
     */
    private async embedChunks(job: Job<FileBatchJobData>): Promise<EmbedChunksResult> {
        const { repositoryId, fileIds } = job.data;

        // Raw SQL: `embedding` is an Unsupported("vector") column, which Prisma's query
        // builder can neither filter on nor write.
        const pending = await this.prisma.$queryRaw<PendingChunk[]>`
            SELECT c.id, f.file_path AS "filePath", c.symbol_name AS "symbolName", c.content
            FROM code_chunks c
            JOIN source_files f ON f.id = c.file_id
            WHERE c.repo_id = ${repositoryId}::uuid
              AND c.file_id = ANY(${fileIds}::uuid[])
              AND c.embedding IS NULL
            ORDER BY c.id`;

        const countTokens = await tokenCounter();
        let embedded = 0;

        for (let start = 0; start < pending.length; start += EMBEDDING_BATCH_SIZE) {
            const batch = pending.slice(start, start + EMBEDDING_BATCH_SIZE);
            const vectors = await embedPassages(batch.map((chunk) => buildEmbeddingText(chunk, countTokens)));

            // One UPDATE for the whole mini-batch: unnest turns the two arrays into rows (id, vector).
            await this.prisma.$executeRaw`
                UPDATE code_chunks AS c
                SET embedding = v.embedding::vector
                FROM unnest(${batch.map((chunk) => chunk.id)}::uuid[], ${vectors.map(toPgVector)}::text[]) AS v(id, embedding)
                WHERE c.id = v.id`;

            embedded += batch.length;
            await job.updateProgress(Math.round((embedded / pending.length) * 100));
        }

        this.logger.log(`Embedded ${embedded} chunks from ${fileIds.length} files (repo ${repositoryId})`);
        return { embedded };
    }
}
