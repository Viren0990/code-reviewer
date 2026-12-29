export const WEBHOOKS_QUEUE = 'webhooks';

/** Everything the worker needs. Unlike indexing jobs, this carries the payload (decision 008). */
export interface WebhookJobData {
  /** X-GitHub-Delivery: a GUID, unique per delivery. Redeliveries reuse it. */
  deliveryId: string;
  /** X-GitHub-Event: `pull_request`, `push`, `installation`, `ping`, … */
  event: string;
  /** The payload's `action` (`opened`, `created`, …); absent for `push` and `ping`. */
  action: string | null;
  payload: Record<string, unknown>;
}

export interface ReceivedWebhook {
  deliveryId: string | undefined;
  event: string | undefined;
  signature: string | undefined;
  rawBody: Buffer | undefined;
}

export type ReceiveResult = {
  status: 'queued' | 'duplicate';
  deliveryId: string;
};
