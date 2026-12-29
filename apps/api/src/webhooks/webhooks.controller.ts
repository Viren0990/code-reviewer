import {
  Controller,
  Headers,
  HttpStatus,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { WebhooksService } from './webhooks.service';
import type { ReceiveResult } from './webhook.types';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhooksService) {}

  /**
   * GitHub posts every App event here. main.ts gives this route the raw request bytes
   * (a Buffer in req.body) instead of parsed JSON: the signature covers the exact bytes.
   */
  @Post('github')
  async github(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Headers('x-github-delivery') deliveryId: string | undefined,
    @Headers('x-github-event') event: string | undefined,
    @Headers('x-hub-signature-256') signature: string | undefined,
  ): Promise<ReceiveResult> {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : undefined;
    const result = await this.webhooks.receive({
      deliveryId,
      event,
      signature,
      rawBody,
    });

    // 202: accepted, work happens later. 200 for a duplicate: nothing more will happen,
    // but GitHub must still see success, or it shows the delivery as failed.
    res.status(
      result.status === 'queued' ? HttpStatus.ACCEPTED : HttpStatus.OK,
    );
    return result;
  }
}
