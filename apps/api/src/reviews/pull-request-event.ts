/** The parts of a `pull_request` webhook payload that start a review (Day 12). */
export interface PullRequestEvent {
  action: string;
  /** The base repository: the one the PR wants to merge into, which is the one we index. */
  githubRepoId: bigint;
  number: number;
  headSha: string;
}

/** Actions that put new code in front of reviewers. */
export const REVIEW_ACTIONS = new Set([
  'opened',
  'synchronize',
  'reopened',
  'ready_for_review',
]);

export function parsePullRequestEvent(
  payload: Record<string, unknown>,
): PullRequestEvent | null {
  const {
    action,
    repository,
    pull_request: pr,
  } = payload as {
    action?: unknown;
    repository?: { id?: unknown };
    pull_request?: { number?: unknown; head?: { sha?: unknown } };
  };
  if (
    typeof action !== 'string' ||
    typeof repository?.id !== 'number' ||
    typeof pr?.number !== 'number' ||
    typeof pr.head?.sha !== 'string'
  ) {
    return null;
  }
  return {
    action,
    githubRepoId: BigInt(repository.id),
    number: pr.number,
    headSha: pr.head.sha,
  };
}
