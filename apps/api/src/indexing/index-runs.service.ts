import { InjectQueue } from "@nestjs/bullmq";
import { Injectable, Logger } from "@nestjs/common";
import type { IndexStatus } from "@prisma/client";
import type { Job, Queue } from "bullmq";
import { PrismaService } from "../prisma/prisma.service";
import { INGEST_JOB_OPTIONS, INGEST_REPO_JOB, INGESTION_QUEUE, type IngestJobData } from "../ingestion/ingestion-queue";
import { errorMessage, isFinalAttempt } from "./index-failure";

/**
 * A lease older than this is presumed dead (its worker crashed and its jobs were lost)
 * and may be taken over. Longer than any real indexing run.
 */
export const INDEX_RUN_LEASE_MS = 60 * 60 * 1000;

/**
 * Names one indexing run: the ingest job that started it. Stable across that job's
 * retries (same id, same timestamp), and unlike a bare job id it can't collide with a
 * job from before a Redis wipe restarted the id counter.
 */
export function indexRunId(job: Pick<Job, "id" | "timestamp">): string {
    return `${job.id}@${job.timestamp}`;
}

export type ClaimResult = "claimed" | "busy" | "missing";

/**
 * One indexing run per repo at a time (Day 11), using a lease in the repositories row.
 *
 *   claim   — at the start of an ingest job: take the lease, or, if another run holds it,
 *             set reindex_requested so that run is followed by one more
 *   release — when the run ends (completed or finally failed): drop the lease and, if a
 *             run was requested meanwhile, queue it
 *
 * Every step is a single UPDATE of the repo's row, so the row lock orders them: a
 * request can't slip in between "is it busy?" and "remember to run again", which would
 * lose a push.
 */
@Injectable()
export class IndexRuns {
    private readonly logger = new Logger(IndexRuns.name);

    constructor(
        private readonly prisma: PrismaService,
        @InjectQueue(INGESTION_QUEUE) private readonly ingestionQueue: Queue<IngestJobData>,
    ) {}

    async claim(repositoryId: string, runId: string, now = new Date()): Promise<ClaimResult> {
        const staleBefore = new Date(now.getTime() - INDEX_RUN_LEASE_MS);
        const rows = await this.prisma.$queryRaw<{ claimed: boolean }[]>`
            WITH current AS (
                SELECT id, (index_run_id IS NULL OR index_run_id = ${runId} OR index_run_started_at < ${staleBefore}) AS claimable
                FROM repositories WHERE id = ${repositoryId}::uuid
                FOR UPDATE
            )
            UPDATE repositories r SET
                index_run_id         = CASE WHEN c.claimable THEN ${runId} ELSE r.index_run_id END,
                index_run_started_at = CASE WHEN c.claimable THEN ${now} ELSE r.index_run_started_at END,
                index_status         = CASE WHEN c.claimable THEN 'INDEXING'::index_status ELSE r.index_status END,
                -- Claimed: this run clones the newest commit, so any earlier request is covered.
                reindex_requested    = NOT c.claimable,
                updated_at           = ${now}
            FROM current c
            WHERE r.id = c.id
            RETURNING c.claimable AS claimed`;
        if (rows.length === 0) return "missing";
        return rows[0].claimed ? "claimed" : "busy";
    }

    /** The run finished: record the commit it indexed, release, and rerun if asked to. */
    async complete(repositoryId: string, runId: string, commitSha: string, now = new Date()): Promise<boolean> {
        const rows = await this.prisma.$queryRaw<{ reindex_requested: boolean }[]>`
            UPDATE repositories SET
                index_run_id = NULL, index_run_started_at = NULL,
                index_status = 'COMPLETED'::index_status, indexed_commit_sha = ${commitSha},
                last_indexed_at = ${now}, index_error = NULL, updated_at = ${now}
            WHERE id = ${repositoryId}::uuid AND index_run_id = ${runId}
            RETURNING reindex_requested`;
        return this.afterRelease(repositoryId, rows);
    }

    /**
     * Records why a job of the run failed. Before the final attempt the repo keeps
     * `statusWhileRetrying` and the lease (the retry continues the same run); the final
     * attempt marks it FAILED and releases. A run that doesn't hold the lease (it lost
     * it, or never got it) must not overwrite the status of the run that does.
     */
    async fail(job: Job, repositoryId: string, runId: string, error: unknown, statusWhileRetrying: IndexStatus): Promise<void> {
        const message = `${job.name}: ${errorMessage(error)}`;
        if (!isFinalAttempt(job, error)) {
            await this.prisma.$executeRaw`
                UPDATE repositories SET index_status = ${statusWhileRetrying}::index_status, index_error = ${message}, updated_at = now()
                WHERE id = ${repositoryId}::uuid AND (index_run_id = ${runId} OR index_run_id IS NULL)`;
            return;
        }
        const rows = await this.prisma.$queryRaw<{ reindex_requested: boolean }[]>`
            UPDATE repositories SET
                index_run_id = NULL, index_run_started_at = NULL,
                index_status = 'FAILED'::index_status, index_error = ${message}, updated_at = now()
            WHERE id = ${repositoryId}::uuid AND (index_run_id = ${runId} OR index_run_id IS NULL)
            RETURNING reindex_requested`;
        // A newer commit may well index fine, so a requested rerun still happens.
        await this.afterRelease(repositoryId, rows);
    }

    /** Queue an ingest job. It claims the lease when it starts, so queuing is always safe. */
    async request(repositoryId: string, options: { full?: boolean } = {}): Promise<void> {
        const data: IngestJobData = options.full ? { repositoryId, full: true } : { repositoryId };
        await this.ingestionQueue.add(INGEST_REPO_JOB, data, INGEST_JOB_OPTIONS);
    }

    private async afterRelease(repositoryId: string, rows: { reindex_requested: boolean }[]): Promise<boolean> {
        if (rows.length === 0) {
            // Not ours any more (taken over as stale) or the repo was deleted: nothing to release.
            this.logger.warn(`Run for repo ${repositoryId} no longer holds its lease; not released`);
            return false;
        }
        if (!rows[0].reindex_requested) return false;
        // reindex_requested stays set until the next run claims the lease, so if this add
        // fails, the request isn't forgotten: the next push still starts a run that clears it.
        await this.request(repositoryId);
        this.logger.log(`Repo ${repositoryId} was asked to re-index during the run; queued one more run`);
        return true;
    }
}
