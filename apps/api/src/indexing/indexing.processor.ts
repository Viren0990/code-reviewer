import { Processor, WorkerHost } from "@nestjs/bullmq";
import { Logger } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { Job } from "bullmq";
import { PrismaService } from "../prisma/prisma.service";
import { chunkFile } from "./chunker/chunker";
import { buildEmbeddingText, hashEmbeddingText } from "./embedding/embedding-text";
import { tokenBudget } from "./embedding/model";
import { errorMessage } from "./index-failure";
import { IndexRuns } from "./index-runs.service";
import {
    CHUNK_FILES_JOB,
    FINALIZE_INDEX_JOB,
    INDEXING_QUEUE,
    type FileBatchJobData,
    type FinalizeIndexJobData,
} from "./indexing-flow";

export interface ChunkFilesResult {
    files: number;
    chunks: number;
    /** Chunks whose embedding was kept from before, because their text didn't change (Day 11). */
    reused?: number;
}

export interface EmbedChunksResult {
    embedded: number;
}

/**
 * The `indexing` queue: chunk-files (split a batch of files into chunks) and
 * finalize-index (mark the repo indexed once every batch is done). Chunking is
 * CPU-bound JavaScript, so a concurrency above ~2 only adds waiting, not speed.
 */
@Processor(INDEXING_QUEUE, { concurrency: 2 })
export class IndexingProcessor extends WorkerHost {
    private readonly logger = new Logger(IndexingProcessor.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly indexRuns: IndexRuns,
    ) {
        super();
    }

    async process(job: Job): Promise<unknown> {
        const { repositoryId, runId } = job.data as { repositoryId: string; runId: string };
        try {
            switch (job.name) {
                case CHUNK_FILES_JOB:
                    return await this.chunkFiles(job as Job<FileBatchJobData>);
                case FINALIZE_INDEX_JOB:
                    return await this.finalizeIndex(job as Job<FinalizeIndexJobData>);
                default:
                    throw new Error(`Unknown job "${job.name}" on the ${INDEXING_QUEUE} queue`);
            }
        } catch (error) {
            this.logger.error(`${job.name} failed for repo ${repositoryId}: ${errorMessage(error)}`, (error as Error)?.stack);
            await this.indexRuns.fail(job, repositoryId, runId, error, "INDEXING");
            throw error;
        }
    }

    /**
     * Idempotent: delete this batch's chunks and insert the new ones in one transaction,
     * so a retry (or a run killed halfway) never leaves duplicates or a half-chunked file.
     */
    private async chunkFiles(job: Job<FileBatchJobData>): Promise<ChunkFilesResult> {
        const { repositoryId, fileIds } = job.data;
        const budget = await tokenBudget();

        // A file deleted since the job was queued (the repo was re-ingested) is simply absent.
        const files = await this.prisma.sourceFile.findMany({
            where: { repoId: repositoryId, id: { in: fileIds } },
            select: { id: true, filePath: true, rawContent: true, language: true },
        });

        const rows: Prisma.CodeChunkCreateManyInput[] = [];
        for (const [index, file] of files.entries()) {
            const chunks = await chunkFile(file.filePath, file.rawContent, { budget });
            for (const chunk of chunks) {
                const text = buildEmbeddingText(chunk, budget.measure);
                rows.push({
                    repoId: repositoryId,
                    fileId: file.id,
                    symbolName: chunk.symbolName,
                    content: chunk.content,
                    kind: chunk.kind,
                    language: file.language,
                    referencedSymbols: chunk.referencedSymbols,
                    startLine: chunk.startLine,
                    endLine: chunk.endLine,
                    contentHash: hashEmbeddingText(text),
                });
            }
            await job.updateProgress(Math.round(((index + 1) / files.length) * 100));
        }

        const reused = await this.replaceChunks(files.map((f) => f.id), rows);

        this.logger.log(`Chunked ${files.length} files into ${rows.length} chunks, ${reused} embeddings reused (repo ${repositoryId})`);
        return { files: files.length, chunks: rows.length, reused };
    }

    /**
     * Swaps the files' old chunks for new ones in one transaction. A new chunk whose
     * content_hash matches an old chunk of the same files takes over its embedding:
     * same hash ⇒ same embedded text ⇒ same vector (decision 006). So editing one function
     * re-embeds that function, not the whole file. embed-chunks then only embeds chunks
     * that are still NULL.
     *
     * The copy happens in SQL (UPDATE … FROM), so vectors never travel through Node.
     */
    private async replaceChunks(fileIds: string[], rows: Prisma.CodeChunkCreateManyInput[]): Promise<number> {
        return this.prisma.$transaction(
            async (tx) => {
                const created = await tx.codeChunk.createManyAndReturn({ data: rows, select: { id: true } });
                const newIds = created.map((c) => c.id);

                const reused = await tx.$executeRaw`
                    UPDATE code_chunks AS fresh
                    SET embedding = old.embedding
                    FROM code_chunks AS old
                    WHERE fresh.id = ANY(${newIds}::uuid[])
                      AND old.file_id = ANY(${fileIds}::uuid[])
                      AND NOT (old.id = ANY(${newIds}::uuid[]))
                      AND old.content_hash = fresh.content_hash
                      AND old.embedding IS NOT NULL`;

                await tx.codeChunk.deleteMany({ where: { fileId: { in: fileIds }, id: { notIn: newIds } } });
                return reused;
            },
            { timeout: 30_000 },
        );
    }

    /** Runs only after every embed-chunks child succeeded. */
    private async finalizeIndex(job: Job<FinalizeIndexJobData>): Promise<ChunkFilesResult & EmbedChunksResult> {
        const { repositoryId, runId, commitSha } = job.data;

        // Children's return values, keyed by job key; grandchildren (chunk-files) aren't included.
        const embedResults = await job.getChildrenValues<EmbedChunksResult>();
        const embedded = Object.values(embedResults).reduce((sum, r) => sum + (r?.embedded ?? 0), 0);

        const [files, chunks, missing] = await Promise.all([
            this.prisma.sourceFile.count({ where: { repoId: repositoryId } }),
            this.prisma.codeChunk.count({ where: { repoId: repositoryId } }),
            this.prisma.$queryRaw<{ count: bigint }[]>`
                SELECT count(*) FROM code_chunks WHERE repo_id = ${repositoryId}::uuid AND embedding IS NULL`,
        ]);
        if (missing[0].count > 0n) {
            // Not fatal: search just can't find those chunks. Worth seeing in the logs.
            this.logger.warn(`${missing[0].count} chunks of repo ${repositoryId} have no embedding`);
        }

        // Releases the lease; a no-op if the repo was deleted meanwhile (App uninstalled, Day 10).
        await this.indexRuns.complete(repositoryId, runId, commitSha);

        this.logger.log(`Indexed repo ${repositoryId} at ${commitSha.slice(0, 7)}: ${files} files, ${chunks} chunks, ${embedded} newly embedded this run`);
        return { files, chunks, embedded };
    }
}
