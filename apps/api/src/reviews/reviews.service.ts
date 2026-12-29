import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { REVIEW_ACTIONS, type PullRequestEvent } from './pull-request-event';
import {
  REVIEW_JOB_OPTIONS,
  REVIEW_PR_JOB,
  REVIEW_QUEUE,
  SKIP_CLOSED,
  SKIP_DRAFT,
  type ReviewJobData,
} from './review-queue';

const REOPENABLE = new Set([SKIP_DRAFT, SKIP_CLOSED]);

/**
 * Turns pull_request webhooks into review jobs (Day 12). A review is identified by
 * (repo, PR number, head SHA): each push to the PR is new code and gets its own review,
 * and the unique index makes a redelivered event a no-op.
 *
 * This only records that a commit wants reviewing. Whether to review it (still open?
 * still the head? a draft?) is decided by the worker, from GitHub's current state, for
 * the same reason as Day 10: events arrive late and out of order.
 */
@Injectable()
export class ReviewsService {
  private readonly logger = new Logger(ReviewsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectQueue(REVIEW_QUEUE)
    private readonly reviewQueue: Queue<ReviewJobData>,
  ) {}

  async handlePullRequest(event: PullRequestEvent): Promise<string> {
    if (!REVIEW_ACTIONS.has(event.action))
      return `action ${event.action} needs no review; ignored`;

    const repo = await this.prisma.repository.findUnique({
      where: { githubRepoId: event.githubRepoId },
    });
    if (!repo) return 'repository not indexed; ignored';

    const label = `${repo.fullName}#${event.number} @ ${event.headSha.slice(0, 7)}`;
    try {
      const review = await this.prisma.pullRequestReview.create({
        data: {
          repoId: repo.id,
          prNumber: event.number,
          headSha: event.headSha,
        },
      });
      await this.enqueueOrUndo(review.id);
      return `review queued for ${label}`;
    } catch (error) {
      if (!(
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ))
        throw error;
    }

    // This commit already has a review. Run it again only if it was skipped for a reason
    // this event may have undone: `ready_for_review` after a draft, `reopened` after closing.
    const existing = await this.prisma.pullRequestReview.findUnique({
      where: {
        repoId_prNumber_headSha: {
          repoId: repo.id,
          prNumber: event.number,
          headSha: event.headSha,
        },
      },
    });
    const reason = existing?.skipReason;
    if (
      !existing ||
      existing.status !== 'SKIPPED' ||
      !reason ||
      !REOPENABLE.has(reason)
    ) {
      return `${label} already has a review; ignored`;
    }
    // Conditional on the state just read, so of two concurrent events only one re-queues.
    const { count } = await this.prisma.pullRequestReview.updateMany({
      where: { id: existing.id, status: 'SKIPPED', skipReason: reason },
      data: { status: 'QUEUED', skipReason: null },
    });
    if (count === 0) return `${label} already has a review; ignored`;

    try {
      await this.reviewQueue.add(
        REVIEW_PR_JOB,
        { reviewId: existing.id },
        REVIEW_JOB_OPTIONS,
      );
    } catch (error) {
      // Put it back, so the webhook's retry finds it SKIPPED and tries again.
      await this.prisma.pullRequestReview.updateMany({
        where: { id: existing.id, status: 'QUEUED' },
        data: { status: 'SKIPPED', skipReason: reason },
      });
      throw error;
    }
    return `review re-queued for ${label} (was skipped: ${reason})`;
  }

  /** If the job can't be queued, delete the row, so a redelivery isn't taken for a duplicate (as on Day 8). */
  private async enqueueOrUndo(reviewId: string): Promise<void> {
    try {
      await this.reviewQueue.add(
        REVIEW_PR_JOB,
        { reviewId },
        REVIEW_JOB_OPTIONS,
      );
    } catch (error) {
      await this.prisma.pullRequestReview
        .delete({ where: { id: reviewId } })
        .catch((undo: unknown) => {
          this.logger.error(
            `Could not delete review ${reviewId} after a failed enqueue: ${String(undo)}`,
          );
        });
      throw error;
    }
  }
}
