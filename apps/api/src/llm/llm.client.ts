import {
  LLM_ATTEMPTS,
  LLM_TIMEOUT_MS,
  MAX_RATE_LIMIT_WAIT_MS,
  type LlmProvider,
  type ReasoningEffort,
} from './llm.config';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  /** Default: the provider's model. */
  model?: string;
  messages: ChatMessage[];
  /** A JSON schema the reply must match ("strict" structured output). */
  schema?: { name: string; schema: Record<string, unknown> };
  maxOutputTokens: number;
  temperature?: number;
  reasoningEffort?: ReasoningEffort;
  /** Our own count of the prompt, to wait for the per-minute limit before sending. */
  estimatedTokens?: number;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
}

export interface ChatResponse {
  content: string;
  /** 'stop' when the model finished; 'length' when it hit maxOutputTokens (output cut off). */
  finishReason: string;
  usage: ChatUsage;
  model: string;
  ms: number;
}

/** The request itself is wrong (bad key, too large, invalid schema): retrying won't help. */
export class LlmRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * The model's reply broke the JSON schema, and the provider refused it (400, json_validate_failed).
 * Depends on what was generated, so another attempt can succeed; `failedGeneration` is
 * what the model wrote.
 */
export class LlmGenerationError extends Error {
  constructor(
    message: string,
    readonly failedGeneration: string,
  ) {
    super(message);
  }
}

/** Might work later: rate limited beyond what we wait for in-process, a 5xx, a timeout. */
export class LlmUnavailableError extends Error {
  constructor(
    message: string,
    /** When the provider said to come back, if it did. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export interface LlmClientOptions {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * An OpenAI-compatible chat API (Groq, DeepSeek) without an SDK (Day 16): one endpoint,
 * and the failure handling is the part worth owning.
 *
 *   429      wait as long as the provider says (retry-after), if that's short; else give up for now
 *   5xx, network, timeout   back off 1 s, 2 s, 4 s
 *   400 json_validate_failed  the reply broke the schema: one more try
 *   other 4xx  the request is wrong: fail at once (LlmRequestError)
 *
 * It also paces itself where the provider says how many tokens are left this minute
 * (Groq's x-ratelimit headers): a request bigger than that waits for the reset instead
 * of collecting a 429. The API key goes only into the Authorization header: never into
 * errors or logs.
 */
export class LlmClient {
  private readonly fetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  /** Per model: tokens left in the current minute, and when the counter is full again. */
  private readonly budget = new Map<
    string,
    { remaining: number; resetAt: number }
  >();

  constructor(
    readonly provider: LlmProvider,
    private readonly apiKey: string,
    options: LlmClientOptions = {},
  ) {
    if (!apiKey) throw new Error(`${provider.apiKeyEnv} is not set`);
    this.fetch = options.fetch ?? globalThis.fetch;
    this.sleep =
      options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = options.now ?? Date.now;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    let lastError: Error | undefined;
    let generationFailures = 0;
    for (let attempt = 1; attempt <= LLM_ATTEMPTS; attempt++) {
      await this.waitForTokens(request);
      try {
        return await this.send(request);
      } catch (error) {
        if (error instanceof LlmRequestError) throw error;
        // A broken reply gets one more try; a second one is the prompt's problem, not luck.
        if (error instanceof LlmGenerationError && generationFailures++ > 0)
          throw error;
        lastError = error as Error;
        if (attempt === LLM_ATTEMPTS) break;
        const wait =
          error instanceof LlmUnavailableError &&
          error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : 1000 * 2 ** (attempt - 1);
        if (wait > MAX_RATE_LIMIT_WAIT_MS) throw error;
        await this.sleep(wait);
      }
    }
    throw lastError!;
  }

  private async waitForTokens({
    model = this.provider.model,
    estimatedTokens,
    maxOutputTokens,
  }: ChatRequest): Promise<void> {
    const state = this.budget.get(model);
    if (!state || estimatedTokens === undefined) return;
    const wait = state.resetAt - this.now();
    // The output counts as it's produced; assume a quarter of the cap, as measured.
    if (wait > 0 && estimatedTokens + maxOutputTokens / 4 > state.remaining) {
      await this.sleep(Math.min(wait, MAX_RATE_LIMIT_WAIT_MS));
    }
  }

  private async send(request: ChatRequest): Promise<ChatResponse> {
    const started = this.now();
    let response: Response;
    try {
      response = await this.fetch(`${this.provider.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(toBody(this.provider, request)),
        signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      });
    } catch (error) {
      throw new LlmUnavailableError(
        `${this.provider.name} unreachable: ${(error as Error).name}: ${(error as Error).message}`,
      );
    }
    const model = request.model ?? this.provider.model;
    this.track(model, response.headers);

    const body = (await response.json().catch(() => ({}))) as ChatBody;
    if (!response.ok) {
      const message = `${this.provider.name} ${response.status}: ${body.error?.message ?? response.statusText}`;
      if (response.status === 429)
        throw new LlmUnavailableError(message, retryAfterMs(response.headers));
      if (response.status >= 500) throw new LlmUnavailableError(message);
      if (body.error?.code === 'json_validate_failed')
        throw new LlmGenerationError(
          message,
          body.error.failed_generation ?? '',
        );
      throw new LlmRequestError(message, response.status);
    }

    const choice = body.choices?.[0];
    if (!choice?.message)
      throw new LlmUnavailableError(
        `${this.provider.name} returned no choices`,
      );
    return {
      content: choice.message.content ?? '',
      finishReason: choice.finish_reason ?? 'unknown',
      usage: {
        promptTokens: body.usage?.prompt_tokens ?? 0,
        completionTokens: body.usage?.completion_tokens ?? 0,
        reasoningTokens:
          body.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      },
      model: body.model ?? model,
      ms: this.now() - started,
    };
  }

  private track(model: string, headers: Headers): void {
    const remaining = Number(headers.get('x-ratelimit-remaining-tokens'));
    const reset = parseDuration(headers.get('x-ratelimit-reset-tokens'));
    if (
      Number.isFinite(remaining) &&
      headers.has('x-ratelimit-remaining-tokens') &&
      reset !== null
    ) {
      this.budget.set(model, { remaining, resetAt: this.now() + reset });
    }
  }
}

interface ChatBody {
  model?: string;
  choices?: { message?: { content?: string | null }; finish_reason?: string }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { message?: string; code?: string; failed_generation?: string };
}

function toBody(
  provider: LlmProvider,
  request: ChatRequest,
): Record<string, unknown> {
  return {
    ...provider.extraBody,
    model: request.model ?? provider.model,
    messages: request.messages,
    [provider.maxTokensParam]: request.maxOutputTokens,
    ...(request.temperature !== undefined && {
      temperature: request.temperature,
    }),
    ...thinking(provider, request.reasoningEffort),
    ...(request.schema && {
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: request.schema.name,
          strict: true,
          schema: request.schema.schema,
        },
      },
    }),
  };
}

function thinking(
  provider: LlmProvider,
  effort: ReasoningEffort | undefined,
): Record<string, unknown> {
  if (!effort) return {};
  if (effort !== 'off') return { reasoning_effort: effort };
  if (!provider.thinkingOffBody)
    throw new Error(`${provider.name} can't switch thinking off`);
  return provider.thinkingOffBody;
}

/** Groq writes durations like "38.347s", "28m48s", "1h2m3s" or "120ms". */
export function parseDuration(value: string | null): number | null {
  if (!value) return null;
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join('') !== value)
    return null;
  const unit = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 } as const;
  return Math.round(
    parts.reduce(
      (sum, [, n, u]) => sum + Number(n) * unit[u as keyof typeof unit],
      0,
    ),
  );
}

function retryAfterMs(headers: Headers): number | undefined {
  const seconds = Number(headers.get('retry-after'));
  if (headers.has('retry-after') && Number.isFinite(seconds))
    return seconds * 1000;
  return parseDuration(headers.get('x-ratelimit-reset-tokens')) ?? undefined;
}
