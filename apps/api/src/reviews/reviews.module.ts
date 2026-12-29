import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { GithubModule } from '../github/github.module';
import { LlmModule } from '../llm/llm.module';
import { ReviewContextBuilder } from '../review-context/review-context.service';
import { RetrievalModule } from '../retrieval/retrieval.module';
import { ReviewPublisher } from '../review-posting/review-publisher';
import { REVIEW_QUEUE } from './review-queue';
import { ReviewsProcessor } from './reviews.processor';
import { ReviewsService } from './reviews.service';

/** pull_request webhooks → `review` queue → diff (Day 12) → context (Days 13–14) → prompts (Day 15) → model (Day 16) → validation (Day 17) → a review on GitHub (Day 18). */
@Module({
  imports: [
    BullModule.registerQueue({ name: REVIEW_QUEUE }),
    GithubModule,
    RetrievalModule,
    LlmModule,
  ],
  providers: [
    ReviewsService,
    ReviewsProcessor,
    ReviewContextBuilder,
    ReviewPublisher,
  ],
  exports: [ReviewsService],
})
export class ReviewsModule {}
