import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Prisma, ReviewStatus } from '@prisma/client';
import { DelayedError, UnrecoverableError, type Job } from 'bullmq';
import {
  GithubAppAuth,
  InstallationUnavailableError,
} from '../github/github-app-auth.service';
import { GithubClient, GithubRefusedError } from '../github/github.client';
import { errorMessage, isFinalAttempt } from '../indexing/index-failure';
import { LlmRequestError, LlmUnavailableError } from '../llm/llm.client';
import { describeGeneratedReview } from '../llm/llm-reviewer';
import { LlmReviewer } from '../llm/llm.module';
import { MAX_RATE_LIMIT_WAIT_MS } from '../llm/llm.config';
import { PrismaService } from '../prisma/prisma.service';
import {
  describeValidation,
  validateComments,
  type RejectedComment,
  type ReviewComment,
} from '../review-comments/validate-comments';
import { ReviewPublisher } from '../review-posting/review-publisher';
import {
  describeContext,
  RetrievalService,
} from '../retrieval/retrieval.service';
import { describeReviewContext } from '../review-context/build-review-context';
import { ReviewContextBuilder } from '../review-context/review-context.service';
import {
  skipReasonFor,
  summarize,
  toChangedFile,
  type DiffSummary,
} from './diff/changed-files';
import {
  REVIEW_QUEUE,
  SKIP_CLOSED,
  SKIP_DRAFT,
  type ReviewJobData,
} from './review-queue';

export interface ReviewOutcome {
  status: ReviewStatus | 'gone';
  reason?: string;
  diff?: DiffSummary;
  /** One-line summary of the retrieved context (Days 13–14). */
  context?: string;
  /** One-line summary of the prompts built from it (Day 15). */
  prompts?: string;
  /** One-line summary of the model's comments (Day 16). */
  comments?: string;
  /** One-line summary of what passed validation (Day 17). */
  validation?: string;
  /** The GitHub review (Day 18). A string: job results are JSON, which has no BigInt. */
  githubReviewId?: string;
  commentsPosted?: number;
}

export const NOTHING_TO_POST = 'no comments worth posting; nothing posted';

/**
 * The `review` queue (Day 12). For one review (one PR at one head commit):
 *
 *   claim → is this still the PR's head, open, not a draft? (asked of GitHub, now)
 *         → supersede older reviews of the PR → fetch and parse the diff → size limits
 *         → retrieve context: changed symbols, callers, definitions, similar code (Days 13–14)
 *         → rank it and fit it, with the diff, into one or more prompts (Day 15)
 *         → one model call per prompt (Day 16)
 *         → validate the comments against the diff: right file, changed line, safe body,
 *           no duplicates, above the threshold, capped (Day 17); saved on the review as a
 *           checkpoint, so a retry posts them without asking the model again
 *         → post one review with line comments, unless it's already on the PR (Day 18)
 *
 * Every status change after the claim is conditional on IN_PROGRESS, so a newer review
 * marking this one SUPERSEDED mid-run is never overwritten.
 */
@Processor(REVIEW_QUEUE, { concurrency: 2 })
export class ReviewsProcessor extends WorkerHost {
  private readonly logger = new Logger(ReviewsProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly github: GithubClient,
    private readonly appAuth: GithubAppAuth,
    private readonly retrieval: RetrievalService,
    private readonly contextBuilder: ReviewContextBuilder,
    private readonly llm: LlmReviewer,
    private readonly publisher: ReviewPublisher,
  ) {
    super();
  }

  async process(
    job: Job<ReviewJobData>,
    token?: string,
  ): Promise<ReviewOutcome> {
    const { reviewId } = job.data;

    // IN_PROGRESS too: a retry, or a job re-run after its worker crashed, continues its own review.
    const { count } = await this.prisma.pullRequestReview.updateMany({
      where: { id: reviewId, status: { in: ['QUEUED', 'IN_PROGRESS'] } },
      data: { status: 'IN_PROGRESS', error: null },
    });
    if (count === 0)
      return {
        status: 'gone',
        reason: 'review was superseded, finished or deleted before it started',
      };

    try {
      return await this.review(reviewId);
    } catch (caught) {
      // A long rate limit (Groq's daily one): come back when it resets, without spending an attempt.
      if (
        caught instanceof LlmUnavailableError &&
        (caught.retryAfterMs ?? 0) > MAX_RATE_LIMIT_WAIT_MS &&
        token
      ) {
        const until = new Date(Date.now() + caught.retryAfterMs!);
        this.logger.warn(
          `Review ${reviewId}: LLM rate limit, postponed until ${until.toISOString()}`,
        );
        await this.prisma.pullRequestReview.updateMany({
          where: { id: reviewId, status: 'IN_PROGRESS' },
          data: {
            error: `waiting for the LLM's rate limit until ${until.toISOString()}`,
          },
        });
        await job.moveToDelayed(until.getTime(), token);
        throw new DelayedError();
      }
      // A request the provider (or GitHub, Day 18) refuses fails the same way next time.
      const error: unknown =
        caught instanceof LlmRequestError ||
        caught instanceof GithubRefusedError
          ? new UnrecoverableError(caught.message)
          : caught;
      const final = isFinalAttempt(job, error);
      this.logger.error(
        `Review ${reviewId} failed${final ? '' : ', will retry'}: ${errorMessage(error)}`,
        (error as Error)?.stack,
      );
      await this.prisma.pullRequestReview.updateMany({
        where: { id: reviewId, status: 'IN_PROGRESS' },
        data: {
          ...(final && { status: 'FAILED' }),
          error: errorMessage(error),
        },
      });
      throw error;
    }
  }

  private async review(reviewId: string): Promise<ReviewOutcome> {
    const review = await this.prisma.pullRequestReview.findUnique({
      where: { id: reviewId },
      include: { repository: { include: { installation: true } } },
    });
    if (!review) return { status: 'gone', reason: 'repository deleted' };
    const { repository: repo } = review;
    const label = `${repo.fullName}#${review.prNumber} @ ${review.headSha.slice(0, 7)}`;

    if (!repo.installation)
      return this.finish(
        reviewId,
        label,
        'SKIPPED',
        'repository is not part of an App installation',
      );
    if (repo.installation.suspendedAt)
      return this.finish(
        reviewId,
        label,
        'SKIPPED',
        'App installation is suspended',
      );

    let token: string;
    try {
      token = await this.appAuth.getInstallationToken(
        repo.installation.githubInstallationId,
      );
    } catch (error) {
      if (error instanceof InstallationUnavailableError)
        return this.finish(reviewId, label, 'SKIPPED', error.message);
      throw error;
    }

    // The event said "review this commit"; GitHub says what the PR is now.
    const pr = await this.github.getPullRequest(
      repo.owner,
      repo.name,
      review.prNumber,
      token,
    );
    if (!pr)
      return this.finish(reviewId, label, 'SKIPPED', 'pull request not found');
    if (pr.headSha !== review.headSha)
      return this.finish(
        reviewId,
        label,
        'SUPERSEDED',
        `head is now ${pr.headSha.slice(0, 7)}`,
      );
    if (pr.state === 'closed')
      return this.finish(reviewId, label, 'SKIPPED', SKIP_CLOSED);
    if (pr.draft) return this.finish(reviewId, label, 'SKIPPED', SKIP_DRAFT);

    // This commit is the PR's head, so any other review of the PR still waiting or running is stale.
    const superseded = await this.prisma.pullRequestReview.updateMany({
      where: {
        repoId: repo.id,
        prNumber: review.prNumber,
        id: { not: reviewId },
        status: { in: ['QUEUED', 'IN_PROGRESS'] },
      },
      data: { status: 'SUPERSEDED' },
    });
    if (superseded.count > 0)
      this.logger.log(
        `${label}: superseded ${superseded.count} older review(s)`,
      );

    let comments: ReviewComment[];
    let rejected: RejectedComment[];
    let model: string;
    let found: Partial<ReviewOutcome> = {};
    if (review.reviewComments !== null) {
      // A retry after the comments were saved (e.g. posting failed): don't pay the model twice.
      comments = review.reviewComments as unknown as ReviewComment[];
      rejected = (review.rejectedComments ??
        []) as unknown as RejectedComment[];
      model =
        (review.llmUsage as { model?: string } | null)?.model ?? 'unknown';
      this.logger.log(
        `${label}: resuming with ${comments.length} saved comments`,
      );
    } else {
      const generated = await this.generate(reviewId, label, review, token);
      if ('status' in generated) return generated;
      ({ comments, rejected, model, found } = generated);
    }

    const result = await this.publisher.publish(
      {
        owner: repo.owner,
        name: repo.name,
        prNumber: review.prNumber,
        reviewId,
        headSha: review.headSha,
        model,
        comments,
        rejected,
      },
      token,
    );
    switch (result.kind) {
      case 'nothing-to-post':
        return {
          ...found,
          ...(await this.finish(
            reviewId,
            label,
            'POSTED',
            NOTHING_TO_POST,
            found.diff,
            {
              commentsPosted: 0,
            },
          )),
          commentsPosted: 0,
        };
      case 'superseded':
        return this.finish(
          reviewId,
          label,
          'SUPERSEDED',
          `head is now ${result.headSha.slice(0, 7)}`,
        );
      case 'gone':
        return this.finish(
          reviewId,
          label,
          'SKIPPED',
          'pull request not found',
        );
      case 'already-posted':
      case 'posted': {
        const reason =
          result.kind === 'already-posted'
            ? `already on the PR as review ${result.githubReviewId}; not posted again`
            : result.inline
              ? `posted review ${result.githubReviewId} with ${comments.length} line comments`
              : `posted review ${result.githubReviewId}; GitHub refused the line comments, so they are in its body`;
        return {
          ...found,
          ...(await this.finish(reviewId, label, 'POSTED', reason, found.diff, {
            githubReviewId: result.githubReviewId,
            commentsPosted: comments.length,
            error:
              result.kind === 'posted' && !result.inline
                ? `line comments refused by GitHub: ${result.refusal}`
                : null,
          })),
          githubReviewId: result.githubReviewId.toString(),
          commentsPosted: comments.length,
        };
      }
    }
  }

  /**
   * Diff → context → prompts → model → validation (Days 12–17), then a checkpoint: the
   * comments are saved before anything is posted. Returns a finished outcome when the
   * review stops early (too large, superseded meanwhile).
   */
  private async generate(
    reviewId: string,
    label: string,
    review: {
      prNumber: number;
      headSha: string;
      repository: { id: string; owner: string; name: string };
    },
    token: string,
  ): Promise<
    | ReviewOutcome
    | {
        comments: ReviewComment[];
        rejected: RejectedComment[];
        model: string;
        found: Partial<ReviewOutcome>;
      }
  > {
    const repo = review.repository;
    const files = (
      await this.github.listPullRequestFiles(
        repo.owner,
        repo.name,
        review.prNumber,
        token,
      )
    ).map(toChangedFile);
    const diff = summarize(files);
    this.logger.log(
      `${label}: ${diff.files} files, ${diff.reviewedFiles} to review (${diff.reviewedLines} changed lines), not reviewed: ${JSON.stringify(diff.notReviewed)}`,
    );

    const skip = skipReasonFor(diff);
    if (skip) return this.finish(reviewId, label, 'SKIPPED', skip, diff);

    const context = await this.retrieval.forPullRequest({
      repoId: repo.id,
      owner: repo.owner,
      name: repo.name,
      headSha: review.headSha,
      files,
      token,
    });
    const summary = describeContext(context);
    this.logger.log(`${label}: ${summary}`);

    const prompts = await this.contextBuilder.build(files, context, {
      inputTokens: this.llm.inputTokens,
    });
    this.logger.log(`${label}: ${describeReviewContext(prompts)}`);

    const generated = await this.llm.review(prompts);
    const comments = describeGeneratedReview(generated);
    this.logger.log(`${label}: ${comments}`);

    const validated = validateComments(generated.comments, files);
    const validation = describeValidation(validated);
    this.logger.log(`${label}: ${validation}`);

    // Checkpoint: from here on a retry only posts.
    const saved = await this.prisma.pullRequestReview.updateMany({
      where: { id: reviewId, status: 'IN_PROGRESS' },
      data: {
        generatedComments:
          generated.comments as unknown as Prisma.InputJsonValue,
        llmUsage: {
          model: generated.model,
          calls: generated.usage,
        } as unknown as Prisma.InputJsonValue,
        reviewComments: validated.accepted as unknown as Prisma.InputJsonValue,
        rejectedComments:
          validated.rejected as unknown as Prisma.InputJsonValue,
      },
    });
    if (saved.count === 0) {
      this.logger.log(`${label}: superseded while running; leaving it`);
      return { status: 'SUPERSEDED', reason: 'superseded while running', diff };
    }

    return {
      comments: validated.accepted,
      rejected: validated.rejected,
      model: generated.model,
      found: {
        diff,
        context: summary,
        prompts: describeReviewContext(prompts),
        comments,
        validation,
      },
    };
  }

  private async finish(
    reviewId: string,
    label: string,
    status: ReviewStatus,
    reason: string,
    diff?: DiffSummary,
    result?: Pick<
      Prisma.PullRequestReviewUpdateManyMutationInput,
      'githubReviewId' | 'commentsPosted' | 'error'
    >,
  ): Promise<ReviewOutcome> {
    const { count } = await this.prisma.pullRequestReview.updateMany({
      where: { id: reviewId, status: 'IN_PROGRESS' },
      data: {
        status,
        skipReason: status === 'SKIPPED' ? reason : null,
        ...result,
      },
    });
    if (count === 0) {
      this.logger.log(`${label}: superseded while running; leaving it`);
      return { status: 'SUPERSEDED', reason: 'superseded while running', diff };
    }
    this.logger.log(`${label}: ${status} (${reason})`);
    return { status, reason, diff };
  }
}
