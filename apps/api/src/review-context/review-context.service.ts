import { Injectable } from '@nestjs/common';
import type { ChangedFile } from '../reviews/diff/changed-files';
import type { PullRequestContext } from '../retrieval/context.types';
import {
  buildReviewContext,
  type BuildOptions,
  type ReviewContext,
} from './build-review-context';
import { reviewTokenCounter } from './review-tokens';

/** buildReviewContext with the review tokenizer (Day 15). */
@Injectable()
export class ReviewContextBuilder {
  async build(
    files: readonly ChangedFile[],
    context: PullRequestContext,
    options?: BuildOptions,
  ): Promise<ReviewContext> {
    return buildReviewContext(
      files,
      context,
      await reviewTokenCounter(),
      options,
    );
  }
}
