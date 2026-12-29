import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Queue } from 'bullmq';
import { EnvironmentVariables } from '../env.validation';
import { PrismaService } from '../prisma/prisma.service';
import { verifyWebhookSignature } from './webhook-signature';
import {
  ReceiveResult,
  ReceivedWebhook,
  WEBHOOKS_QUEUE,
  WebhookJobData,
} from './webhook.types';

/**
 * Accepts a GitHub webhook: verify → parse → dedupe → enqueue. Everything slow happens in
 * WebhooksProcessor, so GitHub gets an answer in milliseconds (it gives up after 10 s).
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);
  private readonly secret: string;

  constructor(
    config: ConfigService<EnvironmentVariables, true>,
    private readonly prisma: PrismaService,
    @InjectQueue(WEBHOOKS_QUEUE) private readonly queue: Queue<WebhookJobData>,
  ) {
    this.secret = config.getOrThrow('GITHUB_WEBHOOK_SECRET');
  }

  async receive({
    deliveryId,
    event,
    signature,
    rawBody,
  }: ReceivedWebhook): Promise<ReceiveResult> {
    // 1. Verify first. Nothing about an unverified request is trusted: not its body, not
    //    its headers. Checking before the dedupe insert also means forged requests can't
    //    fill the webhook_deliveries table.
    if (!rawBody || !verifyWebhookSignature(this.secret, rawBody, signature)) {
      this.logger.warn(
        `Rejected webhook with an invalid signature (delivery ${deliveryId ?? 'unknown'})`,
      );
      throw new UnauthorizedException('Invalid webhook signature');
    }

    // 2. Signed by GitHub, so these are GitHub's headers: check they're present.
    if (!deliveryId || !event) {
      throw new BadRequestException(
        'Missing X-GitHub-Delivery or X-GitHub-Event header',
      );
    }

    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>;
    } catch {
      throw new BadRequestException('Webhook body is not valid JSON');
    }
    const action = typeof payload.action === 'string' ? payload.action : null;

    // 3. Dedupe. GitHub delivers at least once, and a redelivery reuses the delivery ID.
    //    The unique index makes "check and record" one atomic step (study guide §4.3):
    //    of two simultaneous copies, exactly one insert succeeds.
    try {
      await this.prisma.webhookDelivery.create({
        data: { deliveryId, event, action },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        this.logger.log(
          `Duplicate delivery ${deliveryId} (${event}); already accepted`,
        );
        return { status: 'duplicate', deliveryId };
      }
      throw error;
    }

    // 4. Enqueue. jobId = deliveryId is a second guard: BullMQ ignores an add whose ID
    //    it already holds.
    try {
      await this.queue.add(
        event,
        { deliveryId, event, action, payload },
        {
          jobId: deliveryId,
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: { count: 1000 },
          removeOnFail: { count: 1000 },
        },
      );
    } catch (error) {
      // Compensate: forget the delivery, so a redelivery from GitHub isn't mistaken for a
      // duplicate of something we never queued. The 503 marks it failed on GitHub's
      // "Recent deliveries" page, where it can be redelivered.
      this.logger.error(
        `Could not enqueue delivery ${deliveryId}: ${(error as Error).message}`,
      );
      await this.prisma.webhookDelivery
        .delete({ where: { deliveryId } })
        .catch(() => undefined);
      throw new ServiceUnavailableException(
        'Could not queue the webhook; redeliver it later',
      );
    }

    this.logger.log(
      `Queued delivery ${deliveryId}: ${event}${action ? `.${action}` : ''}`,
    );
    return { status: 'queued', deliveryId };
  }
}
