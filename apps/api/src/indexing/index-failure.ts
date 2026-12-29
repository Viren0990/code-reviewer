import { UnrecoverableError, type Job } from 'bullmq';

/**
 * No retry is coming: either this was the last attempt (attemptsMade counts earlier failed
 * attempts), or the error is an UnrecoverableError, which BullMQ fails at once (Day 9).
 */
export function isFinalAttempt(job: Job, error?: unknown): boolean {
  return (
    error instanceof UnrecoverableError ||
    job.attemptsMade + 1 >= (job.opts.attempts ?? 1)
  );
}

/**
 * A one-line reason. Prisma's messages span several lines, starting with the call site and
 * a local file path; the actual reason is the last line.
 */
export function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const lines = message
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? message;
}
