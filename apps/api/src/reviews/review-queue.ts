import type { JobsOptions } from 'bullmq';

export const REVIEW_QUEUE = 'review';
export const REVIEW_PR_JOB = 'review-pr';

/** Only the review's UUID: the worker reads the row, and GitHub, for everything else. */
export interface ReviewJobData {
  reviewId: string;
}

export const REVIEW_JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: { count: 200 },
  removeOnFail: { count: 200 },
};

/** Skip reasons a later event can undo: a draft marked ready, a closed PR reopened. */
export const SKIP_DRAFT = 'draft';
export const SKIP_CLOSED = 'closed';
