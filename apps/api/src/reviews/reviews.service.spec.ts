import { Prisma } from '@prisma/client';
import type { PullRequestEvent } from './pull-request-event';
import { REVIEW_PR_JOB } from './review-queue';
import { ReviewsService } from './reviews.service';

jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

describe('ReviewsService.handlePullRequest', () => {
  const prisma = {
    repository: { findUnique: jest.fn() },
    pullRequestReview: {
      create: jest.fn(),
      delete: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
  };
  const queue = { add: jest.fn() };
  const service = new ReviewsService(prisma as never, queue as never);

  const event: PullRequestEvent = {
    action: 'opened',
    githubRepoId: 42n,
    number: 7,
    headSha: 'c'.repeat(40),
  };
  const duplicate = new Prisma.PrismaClientKnownRequestError(
    'Unique constraint failed',
    { code: 'P2002', clientVersion: 'test' },
  );

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.repository.findUnique.mockResolvedValue({
      id: 'repo-1',
      fullName: 'o/r',
    });
  });

  it('records a review for the head commit and queues it', async () => {
    prisma.pullRequestReview.create.mockResolvedValue({ id: 'rev-1' });

    await expect(service.handlePullRequest(event)).resolves.toMatch(
      /review queued for o\/r#7 @ ccccccc/,
    );
    expect(prisma.pullRequestReview.create).toHaveBeenCalledWith({
      data: { repoId: 'repo-1', prNumber: 7, headSha: event.headSha },
    });
    expect(queue.add).toHaveBeenCalledWith(
      REVIEW_PR_JOB,
      { reviewId: 'rev-1' },
      expect.objectContaining({ attempts: 3 }),
    );
  });

  it.each(['closed', 'edited', 'labeled', 'assigned'])(
    'ignores the %s action',
    async (action) => {
      await expect(
        service.handlePullRequest({ ...event, action }),
      ).resolves.toMatch(/needs no review/);
      expect(prisma.pullRequestReview.create).not.toHaveBeenCalled();
    },
  );

  it('ignores a PR on a repo it does not index', async () => {
    prisma.repository.findUnique.mockResolvedValue(null);
    await expect(service.handlePullRequest(event)).resolves.toMatch(
      /not indexed/,
    );
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('ignores a redelivery: the unique (repo, PR, head) index already has the review', async () => {
    prisma.pullRequestReview.create.mockRejectedValue(duplicate);
    prisma.pullRequestReview.findUnique.mockResolvedValue({
      id: 'rev-1',
      status: 'IN_PROGRESS',
      skipReason: null,
    });

    await expect(service.handlePullRequest(event)).resolves.toMatch(
      /already has a review/,
    );
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('re-queues a review skipped as a draft when the PR is marked ready', async () => {
    prisma.pullRequestReview.create.mockRejectedValue(duplicate);
    prisma.pullRequestReview.findUnique.mockResolvedValue({
      id: 'rev-1',
      status: 'SKIPPED',
      skipReason: 'draft',
    });
    prisma.pullRequestReview.updateMany.mockResolvedValue({ count: 1 });

    await expect(
      service.handlePullRequest({ ...event, action: 'ready_for_review' }),
    ).resolves.toMatch(/re-queued/);
    expect(prisma.pullRequestReview.updateMany).toHaveBeenCalledWith({
      where: { id: 'rev-1', status: 'SKIPPED', skipReason: 'draft' },
      data: { status: 'QUEUED', skipReason: null },
    });
    expect(queue.add).toHaveBeenCalledWith(
      REVIEW_PR_JOB,
      { reviewId: 'rev-1' },
      expect.anything(),
    );
  });

  it('does not re-run a review skipped for a reason an event cannot undo (too large)', async () => {
    prisma.pullRequestReview.create.mockRejectedValue(duplicate);
    prisma.pullRequestReview.findUnique.mockResolvedValue({
      id: 'rev-1',
      status: 'SKIPPED',
      skipReason: 'too large: 80 files',
    });

    await expect(
      service.handlePullRequest({ ...event, action: 'reopened' }),
    ).resolves.toMatch(/already has a review/);
    expect(prisma.pullRequestReview.updateMany).not.toHaveBeenCalled();
  });

  it('deletes the new row if the job cannot be queued, so a redelivery is not taken for a duplicate', async () => {
    prisma.pullRequestReview.create.mockResolvedValue({ id: 'rev-1' });
    prisma.pullRequestReview.delete.mockResolvedValue({});
    queue.add.mockRejectedValue(new Error('Redis down'));

    await expect(service.handlePullRequest(event)).rejects.toThrow(
      'Redis down',
    );
    expect(prisma.pullRequestReview.delete).toHaveBeenCalledWith({
      where: { id: 'rev-1' },
    });
  });

  it('puts a re-queued review back to SKIPPED if the job cannot be queued', async () => {
    prisma.pullRequestReview.create.mockRejectedValue(duplicate);
    prisma.pullRequestReview.findUnique.mockResolvedValue({
      id: 'rev-1',
      status: 'SKIPPED',
      skipReason: 'closed',
    });
    prisma.pullRequestReview.updateMany.mockResolvedValue({ count: 1 });
    queue.add.mockRejectedValue(new Error('Redis down'));

    await expect(
      service.handlePullRequest({ ...event, action: 'reopened' }),
    ).rejects.toThrow('Redis down');
    expect(prisma.pullRequestReview.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'rev-1', status: 'QUEUED' },
      data: { status: 'SKIPPED', skipReason: 'closed' },
    });
  });
});
