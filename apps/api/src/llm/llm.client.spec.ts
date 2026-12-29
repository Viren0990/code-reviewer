import {
  LlmClient,
  LlmGenerationError,
  LlmRequestError,
  LlmUnavailableError,
  parseDuration,
} from './llm.client';
import { LLM_ATTEMPTS, LLM_PROVIDERS, type LlmProvider } from './llm.config';

const KEY = 'sk-secret-test-key';

function reply(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const ok = (
  content = '{"comments":[]}',
  headers: Record<string, string> = {},
) =>
  reply(
    200,
    {
      model: 'm',
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 20,
        completion_tokens_details: { reasoning_tokens: 5 },
      },
    },
    headers,
  );

function setup(provider: LlmProvider = LLM_PROVIDERS.groq) {
  const fetch = jest.fn<Promise<Response>, [string, RequestInit]>();
  const sleep = jest.fn<Promise<void>, [number]>().mockResolvedValue(undefined);
  let now = 1_000_000;
  const client = new LlmClient(provider, KEY, {
    fetch: fetch as never,
    sleep,
    now: () => now,
  });
  return { client, fetch, sleep, advance: (ms: number) => (now += ms) };
}

const request = {
  messages: [{ role: 'user' as const, content: 'hi' }],
  maxOutputTokens: 500,
};
const sent = (fetch: jest.Mock, call = 0) =>
  JSON.parse(
    (fetch.mock.calls[call] as [string, RequestInit])[1].body as string,
  ) as Record<string, unknown>;

describe('LlmClient', () => {
  it("sends an OpenAI-style request with the provider's URL, model and fields", async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(ok());
    const response = await client.chat({
      ...request,
      reasoningEffort: 'medium',
      schema: { name: 's', schema: { type: 'object' } },
    });

    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${KEY}`,
    );
    expect(sent(fetch)).toMatchObject({
      model: 'openai/gpt-oss-120b',
      max_completion_tokens: 500,
      include_reasoning: false,
      reasoning_effort: 'medium',
      response_format: {
        type: 'json_schema',
        json_schema: { name: 's', strict: true },
      },
    });
    expect(response).toMatchObject({
      content: '{"comments":[]}',
      finishReason: 'stop',
      usage: { promptTokens: 100, completionTokens: 20, reasoningTokens: 5 },
    });
  });

  it("uses each provider's own field names, and can switch thinking off where supported", async () => {
    const { client, fetch } = setup(LLM_PROVIDERS.deepseek);
    fetch.mockResolvedValue(ok());
    await client.chat({ ...request, reasoningEffort: 'off' });
    expect(fetch.mock.calls[0][0]).toBe(
      'https://api.deepseek.com/chat/completions',
    );
    const body = sent(fetch);
    expect(body).toMatchObject({
      model: 'deepseek-flash',
      max_tokens: 500,
      thinking: { type: 'disabled' },
    });
    expect(body).not.toHaveProperty('reasoning_effort');
    expect(body).not.toHaveProperty('max_completion_tokens');

    await expect(
      setup().client.chat({ ...request, reasoningEffort: 'off' }),
    ).rejects.toThrow("groq can't switch thinking off");
  });

  it('waits as long as a 429 says when that is short, then retries', async () => {
    const { client, fetch, sleep } = setup();
    fetch
      .mockResolvedValueOnce(
        reply(429, { error: { message: 'slow down' } }, { 'retry-after': '7' }),
      )
      .mockResolvedValueOnce(ok());
    await expect(client.chat(request)).resolves.toMatchObject({
      finishReason: 'stop',
    });
    expect(sleep).toHaveBeenCalledWith(7000);
  });

  it('gives up at once on a long 429 (a daily limit), saying when to come back', async () => {
    const { client, fetch, sleep } = setup();
    fetch.mockResolvedValue(
      reply(
        429,
        { error: { message: 'daily limit' } },
        { 'retry-after': '1800' },
      ),
    );
    const error = await client.chat(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmUnavailableError);
    expect((error as LlmUnavailableError).retryAfterMs).toBe(1_800_000);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('backs off on 5xx and network errors, up to LLM_ATTEMPTS', async () => {
    const { client, fetch, sleep } = setup();
    fetch
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(reply(503, {}));
    await expect(client.chat(request)).rejects.toThrow(LlmUnavailableError);
    expect(fetch).toHaveBeenCalledTimes(LLM_ATTEMPTS);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000]);
  });

  it('fails at once on a request the provider calls invalid, and never puts the key in the error', async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValue(
      reply(413, { error: { message: 'Request too large' } }),
    );
    const error = (await client
      .chat(request)
      .catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(LlmRequestError);
    expect(error.message).toBe('groq 413: Request too large');
    expect(error.message).not.toContain(KEY);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('retries a reply that broke the schema once, then reports what was generated', async () => {
    const { client, fetch } = setup();
    const broken = () =>
      reply(400, {
        error: {
          message: 'Failed to validate JSON',
          code: 'json_validate_failed',
          failed_generation: '{"comm',
        },
      });
    fetch.mockResolvedValueOnce(broken()).mockResolvedValueOnce(ok());
    await expect(client.chat(request)).resolves.toMatchObject({
      finishReason: 'stop',
    });

    fetch.mockReset().mockImplementation(() => Promise.resolve(broken()));
    const error = await client.chat(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmGenerationError);
    expect((error as LlmGenerationError).failedGeneration).toBe('{"comm');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('waits for the per-minute token budget instead of collecting a 429', async () => {
    const { client, fetch, sleep, advance } = setup();
    // A fresh Response each time: a body can be read only once.
    fetch.mockImplementation(() =>
      Promise.resolve(
        ok('{}', {
          'x-ratelimit-remaining-tokens': '1000',
          'x-ratelimit-reset-tokens': '30s',
        }),
      ),
    );
    await client.chat({ ...request, estimatedTokens: 5000 });
    expect(sleep).not.toHaveBeenCalled(); // nothing known yet

    advance(10_000);
    await client.chat({ ...request, estimatedTokens: 5000 });
    expect(sleep).toHaveBeenCalledWith(20_000);

    sleep.mockClear();
    await client.chat({ ...request, estimatedTokens: 100 }); // fits in what's left
    expect(sleep).not.toHaveBeenCalled();
  });

  it('refuses to start without a key', () => {
    expect(() => new LlmClient(LLM_PROVIDERS.deepseek, '')).toThrow(
      'DEEPSEEK_API_KEY is not set',
    );
  });
});

describe('parseDuration', () => {
  it.each([
    ['38.347s', 38_347],
    ['28m48s', 1_728_000],
    ['1h2m3s', 3_723_000],
    ['120ms', 120],
    ['soon', null],
    [null, null],
  ])('%s → %s', (input, ms) => expect(parseDuration(input)).toBe(ms));
});
