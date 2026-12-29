import {
  BadRequestException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { signWebhookBody } from './webhook-signature';
import { WebhooksService } from './webhooks.service';
import type { ConfigService } from '@nestjs/config';
import type { PrismaService } from '../prisma/prisma.service';
import type { Queue } from 'bullmq';
import type { WebhookJobData } from './webhook.types';

// Both modules pull in @nestjs/config, which is ESM-only and can't load in Jest. The
// service gets mocks anyway, so stub the modules themselves.
jest.mock('@nestjs/config', () => ({ ConfigService: class ConfigService {} }));
jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

const secret = 's'.repeat(64);
const payload = { action: 'opened', number: 7 };
const rawBody = Buffer.from(JSON.stringify(payload));
const signed = {
  deliveryId: 'guid-1',
  event: 'pull_request',
  signature: signWebhookBody(secret, rawBody),
  rawBody,
};

function p2002() {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
  });
}

describe('WebhooksService.receive', () => {
  const prisma = { webhookDelivery: { create: jest.fn(), delete: jest.fn() } };
  const queue = { add: jest.fn() };
  let service: WebhooksService;

  beforeEach(() => {
    // resetAllMocks, not clearAllMocks: clearing keeps a mock's behaviour, so one test's
    // mockRejectedValue would leak into the next.
    jest.resetAllMocks();
    prisma.webhookDelivery.create.mockResolvedValue({});
    prisma.webhookDelivery.delete.mockResolvedValue({});
    queue.add.mockResolvedValue({});
    const config = { getOrThrow: () => secret } as unknown as ConfigService;
    service = new WebhooksService(
      config as never,
      prisma as unknown as PrismaService,
      queue as unknown as Queue<WebhookJobData>,
    );
  });

  it('records and queues a correctly signed delivery, keyed by its delivery ID', async () => {
    await expect(service.receive(signed)).resolves.toEqual({
      status: 'queued',
      deliveryId: 'guid-1',
    });

    expect(prisma.webhookDelivery.create).toHaveBeenCalledWith({
      data: { deliveryId: 'guid-1', event: 'pull_request', action: 'opened' },
    });
    expect(queue.add).toHaveBeenCalledWith(
      'pull_request',
      {
        deliveryId: 'guid-1',
        event: 'pull_request',
        action: 'opened',
        payload,
      },
      expect.objectContaining({ jobId: 'guid-1' }),
    );
  });

  it('rejects a bad signature before touching the database or the queue', async () => {
    await expect(
      service.receive({ ...signed, signature: 'sha256=' + '0'.repeat(64) }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(
      service.receive({ ...signed, rawBody: undefined }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.webhookDelivery.create).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('rejects a signed request with no delivery ID or event header', async () => {
    await expect(
      service.receive({ ...signed, deliveryId: undefined }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.receive({ ...signed, event: undefined }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects a signed body that is not JSON', async () => {
    const notJson = Buffer.from('not json');
    await expect(
      service.receive({
        ...signed,
        rawBody: notJson,
        signature: signWebhookBody(secret, notJson),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('answers a duplicate delivery without queuing it again', async () => {
    prisma.webhookDelivery.create.mockRejectedValue(p2002());
    await expect(service.receive(signed)).resolves.toEqual({
      status: 'duplicate',
      deliveryId: 'guid-1',
    });
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('forgets the delivery if it cannot be queued, so a redelivery is not taken for a duplicate', async () => {
    queue.add.mockRejectedValue(new Error('Redis is down'));
    await expect(service.receive(signed)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(prisma.webhookDelivery.delete).toHaveBeenCalledWith({
      where: { deliveryId: 'guid-1' },
    });
  });

  it('passes on database errors other than a duplicate', async () => {
    prisma.webhookDelivery.create.mockRejectedValue(
      new Error('connection lost'),
    );
    await expect(service.receive(signed)).rejects.toThrow('connection lost');
    expect(queue.add).not.toHaveBeenCalled();
  });
});
