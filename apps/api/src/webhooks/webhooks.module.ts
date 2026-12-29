import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { InstallationsModule } from '../installations/installations.module';
import { IngestionModule } from '../ingestion/ingestion.module';
import { ReviewsModule } from '../reviews/reviews.module';
import { WEBHOOKS_QUEUE } from './webhook.types';
import { WebhooksController } from './webhooks.controller';
import { WebhooksProcessor } from './webhooks.processor';
import { WebhooksService } from './webhooks.service';

/** POST /webhooks/github and the worker behind it (Day 8). */
@Module({
  imports: [
    BullModule.registerQueue({ name: WEBHOOKS_QUEUE }),
    InstallationsModule,
    IngestionModule,
    ReviewsModule,
  ],
  controllers: [WebhooksController],
  providers: [WebhooksService, WebhooksProcessor],
})
export class WebhooksModule {}
