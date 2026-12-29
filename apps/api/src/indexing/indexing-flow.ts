import type { FlowJob, JobsOptions } from "bullmq";

// Queues and job names for indexing (decision 005).
export const INDEXING_QUEUE = "indexing";
export const EMBEDDING_QUEUE = "embedding";
export const INDEXING_FLOW_PRODUCER = "indexing-flow";

export const CHUNK_FILES_JOB = "chunk-files";
export const EMBED_CHUNKS_JOB = "embed-chunks";
export const FINALIZE_INDEX_JOB = "finalize-index";

/** A batch is at most this many files and this many bytes of source, whichever comes first. */
export const FILES_PER_BATCH = 50;
export const BYTES_PER_BATCH = 1024 * 1024; // 1 MB

// Job data carries IDs only (a UUID list, never file contents or BigInts): the worker
// reads the current rows from Postgres, so a job can never hold stale data.
export interface FileBatchJobData {
    repositoryId: string;
    /** The indexing run this job belongs to (Day 11's lease). */
    runId: string;
    fileIds: string[];
}

export interface FinalizeIndexJobData {
    repositoryId: string;
    runId: string;
    commitSha: string;
}

export interface SavedFile {
    id: string;
    size: number;
}

/** Groups files into batches of at most FILES_PER_BATCH files and BYTES_PER_BATCH bytes. */
export function batchFileIds(files: readonly SavedFile[]): string[][] {
    const batches: string[][] = [];
    let current: string[] = [];
    let currentBytes = 0;

    for (const file of files) {
        const full = current.length >= FILES_PER_BATCH || currentBytes + file.size > BYTES_PER_BATCH;
        if (current.length > 0 && full) {
            batches.push(current);
            current = [];
            currentBytes = 0;
        }
        current.push(file.id);
        currentBytes += file.size;
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

const CHILD_OPTIONS: JobsOptions = {
    attempts: 3,
    backoff: { type: "exponential", delay: 3000 },
    // Without this, a child that fails for good leaves its parent waiting forever.
    failParentOnFailure: true,
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 1000 },
};

/**
 * The job tree for indexing one repo. BullMQ runs children before their parent, so
 * reading bottom-up, for each batch of files:
 *
 *   finalize-index                     (indexing)   runs once, after every batch is embedded
 *   ├─ embed-chunks  [batch 1]         (embedding)  runs once its chunk-files child is done
 *   │   └─ chunk-files  [batch 1]      (indexing)   runs first
 *   ├─ embed-chunks  [batch 2]
 *   │   └─ chunk-files  [batch 2]
 *   └─ …
 *
 * Batches move independently: batch 1 can be embedding while batch 2 is still chunking.
 */
export function buildIndexingFlow(repositoryId: string, runId: string, commitSha: string, files: readonly SavedFile[]): FlowJob {
    const children: FlowJob[] = batchFileIds(files).map((fileIds) => {
        const data: FileBatchJobData = { repositoryId, runId, fileIds };
        return {
            name: EMBED_CHUNKS_JOB,
            queueName: EMBEDDING_QUEUE,
            data,
            opts: CHILD_OPTIONS,
            children: [{ name: CHUNK_FILES_JOB, queueName: INDEXING_QUEUE, data, opts: CHILD_OPTIONS }],
        };
    });

    const data: FinalizeIndexJobData = { repositoryId, runId, commitSha };
    return {
        name: FINALIZE_INDEX_JOB,
        queueName: INDEXING_QUEUE,
        data,
        opts: { attempts: 3, backoff: { type: "exponential", delay: 3000 }, removeOnComplete: { count: 100 }, removeOnFail: { count: 100 } },
        children,
    };
}
