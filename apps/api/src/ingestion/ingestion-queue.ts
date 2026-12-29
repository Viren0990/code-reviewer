import type { JobsOptions } from 'bullmq';

export const INGESTION_QUEUE = 'ingestion-queue';
export const INGEST_REPO_JOB = 'ingest-repo';

/** Only the UUID goes into job data: a BigInt would make JSON.stringify throw. */
export interface IngestJobData {
  repositoryId: string;
  /** Re-chunk every file, not only changed ones (e.g. after the chunker changed). */
  full?: boolean;
}

export const INGEST_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 3000 },
  removeOnComplete: { count: 50 },
  removeOnFail: { count: 100 },
};
