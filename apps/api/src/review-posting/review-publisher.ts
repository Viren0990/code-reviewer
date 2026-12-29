import { Injectable, Logger } from '@nestjs/common';
import { GithubClient, GithubRefusedError } from '../github/github.client';
import {
  hasMarker,
  renderComment,
  renderFallbackBody,
  renderReviewBody,
  type ReviewSummary,
} from './render-review';

export interface PublishRequest extends ReviewSummary {
  owner: string;
  name: string;
  prNumber: number;
}

export type PublishResult =
  /** Validation left nothing worth saying: no review is posted (silence, not "looks good"). */
  | { kind: 'nothing-to-post' }
  /** A review with our marker is already on the PR: a retry after a crash. Not posted again. */
  | { kind: 'already-posted'; githubReviewId: bigint }
  /** The PR moved on while we worked; the review of the new head will post instead. */
  | { kind: 'superseded'; headSha: string }
  | { kind: 'gone' }
  | {
      kind: 'posted';
      githubReviewId: bigint;
      inline: boolean;
      refusal?: string;
    };

/**
 * Posts one review per review row, at most once (Day 18).
 *
 *   nothing to say? → already on the PR (our marker)? → still the PR's head?
 *   → POST the review with line comments → refused (422)? the same review, comments listed in its body
 *
 * The marker check comes first: if we posted and then crashed, the PR may have moved on
 * since, and the review is still ours. "Check, then post" isn't atomic: two workers running
 * the same review at the same moment could both post. BullMQ's job lock makes that rare
 * (a stalled job re-run while the first is still alive), and the marker makes it visible.
 */
@Injectable()
export class ReviewPublisher {
  private readonly logger = new Logger(ReviewPublisher.name);

  constructor(private readonly github: GithubClient) {}

  async publish(req: PublishRequest, token: string): Promise<PublishResult> {
    if (req.comments.length === 0) return { kind: 'nothing-to-post' };

    const existing = (
      await this.github.listPullRequestReviews(
        req.owner,
        req.name,
        req.prNumber,
        token,
      )
    ).find((r) => hasMarker(r.body, req.reviewId));
    if (existing)
      return { kind: 'already-posted', githubReviewId: existing.id };

    // The review took a while (the model): is this commit still what the PR shows?
    const pr = await this.github.getPullRequest(
      req.owner,
      req.name,
      req.prNumber,
      token,
    );
    if (!pr) return { kind: 'gone' };
    if (pr.headSha !== req.headSha)
      return { kind: 'superseded', headSha: pr.headSha };

    const post = (
      body: string,
      comments: { path: string; line: number; body: string }[],
    ) =>
      this.github.createPullRequestReview(
        req.owner,
        req.name,
        req.prNumber,
        { commitId: req.headSha, body, comments },
        token,
      );

    try {
      const id = await post(
        renderReviewBody(req),
        req.comments.map((c) => ({
          path: c.path,
          line: c.line,
          body: renderComment(c),
        })),
      );
      return { kind: 'posted', githubReviewId: id, inline: true };
    } catch (error) {
      // 422: GitHub can't place a comment (validation should prevent it; if it happens,
      // the findings matter more than their position). Other refusals are thrown.
      if (!(error instanceof GithubRefusedError) || error.status !== 422)
        throw error;
      this.logger.warn(
        `${req.owner}/${req.name}#${req.prNumber}: line comments refused (${error.message}); posting them in the review body`,
      );
      const id = await post(renderFallbackBody(req, error.message), []);
      return {
        kind: 'posted',
        githubReviewId: id,
        inline: false,
        refusal: error.message,
      };
    }
  }
}
