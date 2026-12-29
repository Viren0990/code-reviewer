import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { InstallationsService } from '../installations/installations.service';
import { IngestionService } from '../ingestion/ingestion.service';
import { parsePushEvent } from '../ingestion/push-event';
import { parsePullRequestEvent } from '../reviews/pull-request-event';
import { ReviewsService } from '../reviews/reviews.service';
import { WEBHOOKS_QUEUE, type WebhookJobData } from './webhook.types';

export type WebhookOutcome = { handled: boolean; note: string };

/** Events about an installation or the repos it can access: all answered by one sync (Day 10). */
const INSTALLATION_EVENTS = new Set([
  'installation',
  'installation_repositories',
  'installation_target',
]);

/**
 * Routes each verified, deduplicated webhook by event. Each later day replaces one line
 * of the switch with a real handler. A handler that throws is retried (3 attempts), so
 * handlers must be idempotent.
 */
@Processor(WEBHOOKS_QUEUE, { concurrency: 5 })
export class WebhooksProcessor extends WorkerHost {
  private readonly logger = new Logger(WebhooksProcessor.name);

  constructor(
    private readonly installations: InstallationsService,
    private readonly ingestion: IngestionService,
    private readonly reviews: ReviewsService,
  ) {
    super();
  }

  async process(job: Job<WebhookJobData>): Promise<WebhookOutcome> {
    const { deliveryId, event, action, payload } = job.data;
    const label = `${event}${action ? `.${action}` : ''} (delivery ${deliveryId})`;
    const outcome = await this.route(event, payload);
    this.logger.log(`${label}: ${outcome.note}`);
    return outcome;
  }

  private async route(
    event: string,
    payload: Record<string, unknown>,
  ): Promise<WebhookOutcome> {
    if (INSTALLATION_EVENTS.has(event)) {
      const installation = payload.installation as { id?: number } | undefined;
      if (typeof installation?.id !== 'number') {
        return {
          handled: false,
          note: 'no installation id in payload; ignored',
        };
      }
      // The event only says *which* installation changed; sync asks GitHub what it is now.
      const result = await this.installations.sync(BigInt(installation.id));
      return {
        handled: true,
        note: `installation sync → ${JSON.stringify(result)}`,
      };
    }

    switch (event) {
      case 'ping':
        // Sent when the App is created or its webhook settings change.
        return {
          handled: true,
          note: `ping from hook ${String(payload.hook_id)}: "${String(payload.zen)}"`,
        };
      case 'push': {
        const push = parsePushEvent(payload);
        if (!push)
          return { handled: false, note: 'malformed push payload; ignored' };
        return { handled: true, note: await this.ingestion.handlePush(push) };
      }
      case 'pull_request': {
        const pr = parsePullRequestEvent(payload);
        if (!pr)
          return {
            handled: false,
            note: 'malformed pull_request payload; ignored',
          };
        return {
          handled: true,
          note: await this.reviews.handlePullRequest(pr),
        };
      }
      default:
        // Not an error: GitHub may send events we never asked to handle.
        return { handled: false, note: 'event not used by this App; ignored' };
    }
  }
}
