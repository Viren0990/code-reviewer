import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { INGESTION_QUEUE } from '../ingestion/ingestion-queue';
import { EmbeddingProcessor } from './embedding.processor';
import { IndexRuns } from './index-runs.service';
import { EMBEDDING_QUEUE, INDEXING_QUEUE } from './indexing-flow';
import { IndexingProcessor } from './indexing.processor';

/** Workers for the indexing flow that IngestionProcessor starts (Days 5–6), and the per-repo lease (Day 11). */
@Module({
  imports: [
    BullModule.registerQueue(
      { name: INDEXING_QUEUE },
      { name: EMBEDDING_QUEUE },
    ),
    // IndexRuns queues the follow-up run when a repo changed during indexing.
    BullModule.registerQueue({ name: INGESTION_QUEUE }),
  ],
  providers: [IndexingProcessor, EmbeddingProcessor, IndexRuns],
  exports: [IndexRuns],
})
export class IndexingModule {}
