import * as fs from 'node:fs';
import * as path from 'node:path';
import { UnrecoverableError } from 'bullmq';
import { DelayedError } from 'bullmq';
import { LlmRequestError, LlmUnavailableError } from '../llm/llm.client';
import { buildReviewContext } from '../review-context/build-review-context';
import { GithubRefusedError } from '../github/github.client';
import { NOTHING_TO_POST, ReviewsProcessor } from './reviews.processor';

jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));
// The real module loads tree-sitter and the embedding model; the worker's own logic is what's tested here.
jest.mock('../retrieval/retrieval.service', () => ({
  RetrievalService: class RetrievalService {},
  describeContext: () => 'context summary',
}));
// The real builder loads the Llama 3 tokenizer; ~4 characters a token is close enough here.
jest.mock('../review-context/review-context.service', () => ({
  ReviewContextBuilder: class ReviewContextBuilder {},
}));
jest.mock('../github/github-app-auth.service', () => ({
  GithubAppAuth: class GithubAppAuth {},
  InstallationUnavailableError: class InstallationUnavailableError extends Error {},
}));

const kyFiles = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, 'diff/__fixtures__/ky-pr-600-files.json'),
    'utf8',
  ),
) as unknown[];

const generated = {
  model: 'deepseek-flash',
  comments: [
    {
      // An added line of the fixture's diff: kept.
      path: 'source/core/Ky.ts',
      line: 182,
      severity: 'warning',
      body: 'The json body replaces an explicit body without a warning.',
      batch: 1,
    },
    {
      // Not in the diff: GitHub would refuse it, so the validator drops it.
      path: 'source/core/Ky.ts',
      line: 5,
      severity: 'critical',
      body: 'This import is unused and will fail the lint step.',
      batch: 1,
    },
  ],
  usage: [
    {
      batch: 1,
      promptTokens: 120,
      completionTokens: 30,
      reasoningTokens: 0,
      estimatedPromptTokens: 110,
      finishReason: 'stop',
      ms: 5,
    },
  ],
};

describe('ReviewsProcessor', () => {
  const prisma = {
    pullRequestReview: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  const github = { getPullRequest: jest.fn(), listPullRequestFiles: jest.fn() };
  const appAuth = { getInstallationToken: jest.fn() };
  const retrieval = { forPullRequest: jest.fn() };
  const contextBuilder = {
    build: (files: never, context: never, options: never) =>
      buildReviewContext(
        files,
        context,
        (t) => Math.ceil(t.length / 4),
        options,
      ),
  };
  const llm = { inputTokens: 12_000, review: jest.fn() };
  const publisher = { publish: jest.fn() };
  const processor = new ReviewsProcessor(
    prisma as never,
    github as never,
    appAuth as never,
    retrieval as never,
    contextBuilder as never,
    llm as never,
    publisher as never,
  );

  const HEAD = 'h'.repeat(40);
  const review = {
    id: 'rev-1',
    prNumber: 7,
    headSha: HEAD,
    // Nothing saved yet: a first attempt (Day 18's checkpoint is these columns).
    reviewComments: null,
    rejectedComments: null,
    llmUsage: null,
    repository: {
      id: 'repo-1',
      owner: 'o',
      name: 'r',
      fullName: 'o/r',
      installation: { githubInstallationId: 9n, suspendedAt: null },
    },
  };
  const openPr = {
    number: 7,
    state: 'open',
    draft: false,
    headSha: HEAD,
    changedFiles: 5,
  };
  const job = (attemptsMade = 0) =>
    ({
      data: { reviewId: 'rev-1' },
      attemptsMade,
      opts: { attempts: 3 },
    }) as never;

  /** The data of every status the review was finished with (updateMany calls after the claim). */
  const finishes = () =>
    (prisma.pullRequestReview.updateMany.mock.calls as [{ data: unknown }][])
      .slice(1)
      .map(([args]) => args.data);

  beforeEach(() => {
    jest.resetAllMocks();
    prisma.pullRequestReview.updateMany.mockResolvedValue({ count: 1 });
    prisma.pullRequestReview.findUnique.mockResolvedValue(review);
    appAuth.getInstallationToken.mockResolvedValue('ghs_token');
    github.getPullRequest.mockResolvedValue(openPr);
    github.listPullRequestFiles.mockResolvedValue(kyFiles);
    retrieval.forPullRequest.mockResolvedValue({
      changed: [],
      removedSymbols: [],
      callers: [],
      definitions: [],
      similar: [],
    });
    llm.review.mockResolvedValue(generated);
    publisher.publish.mockResolvedValue({
      kind: 'posted',
      githubReviewId: 123n,
      inline: true,
    });
  });

  it('reviews the current head and posts the validated comments, superseding older reviews of the PR', async () => {
    const outcome = await processor.process(job());

    expect(outcome).toMatchObject({
      status: 'POSTED',
      reason: 'posted review 123 with 1 line comments',
      diff: { files: 5, reviewedFiles: 4 },
      githubReviewId: '123', // a string: BullMQ stores job results as JSON
      commentsPosted: 1,
    });
    expect(outcome.prompts).toMatch(/^batch 1\/1: 4 files, \d+\/11200 tokens/);
    expect(outcome.comments).toBe(
      '2 comments (1 critical, 1 warning, 0 suggestion) from 1 calls, 150 tokens',
    );
    expect(outcome.validation).toBe(
      '1 comments to post, 1 rejected (1 off-diff)',
    );
    // Checkpoint before posting: what the model said, what passed and what was dropped,
    // with the reason. Then the GitHub review.
    expect(finishes().at(-2)).toEqual({
      generatedComments: generated.comments,
      llmUsage: { model: 'deepseek-flash', calls: generated.usage },
      reviewComments: [{ ...generated.comments[0], alsoAt: [] }],
      rejectedComments: [
        {
          comment: generated.comments[1],
          rule: 'off-diff',
          reason: 'line 5 of source/core/Ky.ts is not part of the diff',
        },
      ],
    });
    expect(finishes().at(-1)).toEqual({
      status: 'POSTED',
      skipReason: null,
      githubReviewId: 123n,
      commentsPosted: 1,
      error: null,
    });
    expect(publisher.publish).toHaveBeenCalledWith(
      {
        owner: 'o',
        name: 'r',
        prNumber: 7,
        reviewId: 'rev-1',
        headSha: HEAD,
        model: 'deepseek-flash',
        comments: [{ ...generated.comments[0], alsoAt: [] }],
        rejected: [expect.objectContaining({ rule: 'off-diff' })],
      },
      'ghs_token',
    );
    expect(prisma.pullRequestReview.updateMany).toHaveBeenNthCalledWith(2, {
      where: {
        repoId: 'repo-1',
        prNumber: 7,
        id: { not: 'rev-1' },
        status: { in: ['QUEUED', 'IN_PROGRESS'] },
      },
      data: { status: 'SUPERSEDED' },
    });
    expect(github.listPullRequestFiles).toHaveBeenCalledWith(
      'o',
      'r',
      7,
      'ghs_token',
    );
    expect(retrieval.forPullRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        repoId: 'repo-1',
        owner: 'o',
        name: 'r',
        headSha: HEAD,
        token: 'ghs_token',
      }),
    );
  });

  it('does nothing if the review is no longer queued (superseded before it started)', async () => {
    prisma.pullRequestReview.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(processor.process(job())).resolves.toMatchObject({
      status: 'gone',
    });
    expect(github.getPullRequest).not.toHaveBeenCalled();
  });

  it('marks itself SUPERSEDED when the PR head has moved on (a late event)', async () => {
    github.getPullRequest.mockResolvedValue({
      ...openPr,
      headSha: 'n'.repeat(40),
    });
    await expect(processor.process(job())).resolves.toMatchObject({
      status: 'SUPERSEDED',
    });
    expect(finishes()).toEqual([{ status: 'SUPERSEDED', skipReason: null }]);
    expect(github.listPullRequestFiles).not.toHaveBeenCalled();
  });

  it.each([
    ['a draft', { draft: true }, 'draft'],
    ['a closed PR', { state: 'closed' }, 'closed'],
  ])(
    'skips %s with a reason a later event can undo',
    async (_name, change, reason) => {
      github.getPullRequest.mockResolvedValue({ ...openPr, ...change });
      await processor.process(job());
      expect(finishes()).toEqual([{ status: 'SKIPPED', skipReason: reason }]);
    },
  );

  it('skips a PR that is too large', async () => {
    const big = Array.from({ length: 60 }, (_, i) => ({
      filename: `src/f${i}.ts`,
      status: 'added',
      additions: 1,
      deletions: 0,
      patch: '@@ -0,0 +1 @@\n+x',
    }));
    github.listPullRequestFiles.mockResolvedValue(big);
    await expect(processor.process(job())).resolves.toMatchObject({
      status: 'SKIPPED',
      reason: expect.stringMatching(/too large: 60 files/) as string,
    });
  });

  it('does not overwrite SUPERSEDED set by a newer review while it ran', async () => {
    prisma.pullRequestReview.updateMany
      .mockResolvedValueOnce({ count: 1 }) // claim
      .mockResolvedValueOnce({ count: 0 }) // supersede others
      .mockResolvedValueOnce({ count: 0 }); // checkpoint: no longer IN_PROGRESS
    await expect(processor.process(job())).resolves.toMatchObject({
      status: 'SUPERSEDED',
      reason: 'superseded while running',
    });
    expect(publisher.publish).not.toHaveBeenCalled();
  });

  describe('posting (Day 18)', () => {
    const saved = {
      ...review,
      reviewComments: [
        {
          path: 'a.ts',
          line: 3,
          severity: 'critical',
          body: 'Boom here, really.',
          batch: 1,
          alsoAt: [],
        },
      ],
      rejectedComments: [],
      llmUsage: { model: 'deepseek-flash', calls: [] },
    };

    it('a retry with saved comments only posts: no diff, no model call', async () => {
      prisma.pullRequestReview.findUnique.mockResolvedValue(saved);
      const outcome = await processor.process(job(1));
      expect(llm.review).not.toHaveBeenCalled();
      expect(github.listPullRequestFiles).not.toHaveBeenCalled();
      expect(publisher.publish).toHaveBeenCalledWith(
        expect.objectContaining({
          comments: saved.reviewComments,
          model: 'deepseek-flash',
        }),
        'ghs_token',
      );
      expect(outcome).toMatchObject({ status: 'POSTED', commentsPosted: 1 });
    });

    it('records a review already on the PR instead of posting it again', async () => {
      prisma.pullRequestReview.findUnique.mockResolvedValue(saved);
      publisher.publish.mockResolvedValue({
        kind: 'already-posted',
        githubReviewId: 77n,
      });
      await expect(processor.process(job(1))).resolves.toMatchObject({
        status: 'POSTED',
        reason: 'already on the PR as review 77; not posted again',
        githubReviewId: '77',
      });
      expect(finishes().at(-1)).toMatchObject({
        status: 'POSTED',
        githubReviewId: 77n,
      });
    });

    it('posts nothing when validation left nothing worth saying', async () => {
      publisher.publish.mockResolvedValue({ kind: 'nothing-to-post' });
      await expect(processor.process(job())).resolves.toMatchObject({
        status: 'POSTED',
        reason: NOTHING_TO_POST,
        commentsPosted: 0,
      });
      expect(finishes().at(-1)).toEqual({
        status: 'POSTED',
        skipReason: null,
        commentsPosted: 0,
      });
    });

    it('records when GitHub took the comments only in the review body', async () => {
      publisher.publish.mockResolvedValue({
        kind: 'posted',
        githubReviewId: 5n,
        inline: false,
        refusal: 'Line could not be resolved',
      });
      await processor.process(job());
      expect(finishes().at(-1)).toMatchObject({
        status: 'POSTED',
        error: 'line comments refused by GitHub: Line could not be resolved',
      });
    });

    it('marks itself SUPERSEDED when the PR moved on while it worked', async () => {
      publisher.publish.mockResolvedValue({
        kind: 'superseded',
        headSha: 'f'.repeat(40),
      });
      await expect(processor.process(job())).resolves.toMatchObject({
        status: 'SUPERSEDED',
        reason: 'head is now fffffff',
      });
    });

    it('fails at once when GitHub refuses the review (a missing permission does not fix itself)', async () => {
      publisher.publish.mockRejectedValue(
        new GithubRefusedError(403, 'Resource not accessible by integration'),
      );
      await expect(processor.process(job())).rejects.toThrow(
        'Resource not accessible by integration',
      );
      expect(finishes().at(-1)).toEqual({
        status: 'FAILED',
        error: 'Resource not accessible by integration',
      });
    });
  });

  it('keeps the review IN_PROGRESS on a retryable failure, and marks it FAILED on the last attempt', async () => {
    github.getPullRequest.mockRejectedValue(
      new Error('GitHub API returned 502'),
    );

    await expect(processor.process(job(0))).rejects.toThrow('502');
    expect(prisma.pullRequestReview.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'rev-1', status: 'IN_PROGRESS' },
      data: { error: 'GitHub API returned 502' },
    });

    await expect(processor.process(job(2))).rejects.toThrow('502');
    expect(prisma.pullRequestReview.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'rev-1', status: 'IN_PROGRESS' },
      data: { status: 'FAILED', error: 'GitHub API returned 502' },
    });
  });

  it('treats an UnrecoverableError as final', async () => {
    github.getPullRequest.mockRejectedValue(new UnrecoverableError('no'));
    await expect(processor.process(job(0))).rejects.toThrow('no');
    expect(prisma.pullRequestReview.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { status: 'FAILED', error: 'no' } }),
    );
  });

  describe('when the LLM fails (Day 16)', () => {
    it('fails the review at once when the provider calls the request invalid', async () => {
      llm.review.mockRejectedValue(
        new LlmRequestError('deepseek 401: Authentication Fails', 401),
      );
      const error = (await processor
        .process(job(0))
        .catch((e: unknown) => e)) as Error;
      expect(error.name).toBe('UnrecoverableError');
      expect(finishes().at(-1)).toEqual({
        status: 'FAILED',
        error: 'deepseek 401: Authentication Fails',
      });
    });

    it('postpones the job until a long rate limit resets, without spending an attempt', async () => {
      llm.review.mockRejectedValue(
        new LlmUnavailableError('groq 429: daily limit', 30 * 60_000),
      );
      const moveToDelayed = jest.fn().mockResolvedValue(undefined);
      const delayedJob = {
        data: { reviewId: 'rev-1' },
        attemptsMade: 0,
        opts: { attempts: 3 },
        moveToDelayed,
      } as never;

      const before = Date.now();
      await expect(
        processor.process(delayedJob, 'lock-token'),
      ).rejects.toBeInstanceOf(DelayedError);
      const [until, token] = moveToDelayed.mock.calls[0] as [number, string];
      expect(token).toBe('lock-token');
      expect(until - before).toBeGreaterThanOrEqual(30 * 60_000);
      // Still IN_PROGRESS, with a note: the claim accepts IN_PROGRESS when the job comes back.
      expect(finishes().at(-1)).toEqual({
        error: expect.stringMatching(
          /^waiting for the LLM's rate limit until /,
        ) as string,
      });
    });

    it("leaves a short outage to the job's own retries", async () => {
      llm.review.mockRejectedValue(
        new LlmUnavailableError('deepseek 503: overloaded'),
      );
      await expect(processor.process(job(0), 'lock-token')).rejects.toThrow(
        'deepseek 503: overloaded',
      );
      expect(finishes().at(-1)).toEqual({ error: 'deepseek 503: overloaded' });
    });
  });
});
