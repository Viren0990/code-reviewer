import { Module } from '@nestjs/common';
import { IngestionService } from './ingestion.service';
import { IngestionController } from './ingestion.controller';
import { IngestionProcessor } from './ingestion.processor';
import { BullModule } from '@nestjs/bullmq';
import { GithubModule } from '../github/github.module';
import { INDEXING_FLOW_PRODUCER } from '../indexing/indexing-flow';
import { IndexingModule } from '../indexing/indexing.module';
import { INGESTION_QUEUE } from './ingestion-queue';

@Module({
  imports: [
    // Only register the queue name here — connection is inherited from BullModule.forRoot() in AppModule
    BullModule.registerQueue({ name: INGESTION_QUEUE }),
    // Adds the chunk → embed → finalize job tree once the files are saved (Day 5).
    BullModule.registerFlowProducer({ name: INDEXING_FLOW_PRODUCER }),
    GithubModule,
    IndexingModule, // IndexRuns: the per-repo lease (Day 11)
  ],
  providers: [IngestionService, IngestionProcessor],
  exports: [IngestionService], // InstallationsService queues repos it discovers (Day 10)
  controllers: [IngestionController],
})
export class IngestionModule {}
