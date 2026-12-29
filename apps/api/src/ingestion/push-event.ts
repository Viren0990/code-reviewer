/** The parts of a `push` webhook payload that re-indexing uses (Day 11). */
export interface PushEvent {
  githubRepoId: bigint;
  /** `refs/heads/main`, `refs/tags/v1.0`, … */
  ref: string;
  defaultBranch: string;
  /** The new head commit; all zeros when the branch was deleted. */
  after: string;
  deleted: boolean;
}

/** Reads a push payload, or returns null if it lacks what we need. */
export function parsePushEvent(
  payload: Record<string, unknown>,
): PushEvent | null {
  const repository = payload.repository as
    { id?: unknown; default_branch?: unknown } | undefined;
  const { ref, after, deleted } = payload;
  if (
    typeof repository?.id !== 'number' ||
    typeof repository.default_branch !== 'string' ||
    typeof ref !== 'string' ||
    typeof after !== 'string'
  ) {
    return null;
  }
  return {
    githubRepoId: BigInt(repository.id),
    ref,
    defaultBranch: repository.default_branch,
    after,
    deleted: deleted === true,
  };
}
