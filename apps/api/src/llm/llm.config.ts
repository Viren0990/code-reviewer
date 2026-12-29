/**
 * The review model and how it's called (Day 16). Both providers speak OpenAI's chat
 * completions API; what differs is a profile: URL, key, model, limits and budget.
 * Chosen with LLM_PROVIDER in .env.
 */

export type LlmProviderName = 'groq' | 'deepseek';

export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high';

export interface LlmProvider {
  name: LlmProviderName;
  baseUrl: string;
  /** The .env variable holding its key. */
  apiKeyEnv: 'GROQ_API_KEY' | 'DEEPSEEK_API_KEY';
  model: string;
  /** Tokens in one review prompt (Day 15's builder fills up to this). */
  inputTokens: number;
  /** Output cap per call, reasoning included. */
  maxOutputTokens: number;
  /** Name of the output-cap field: Groq deprecated max_tokens, DeepSeek uses it. */
  maxTokensParam: 'max_completion_tokens' | 'max_tokens';
  /** How long the model thinks before answering; 'off' only where `thinkingOffBody` exists. */
  reasoningEffort: ReasoningEffort;
  /** Extra request fields only this provider understands. */
  extraBody: Record<string, unknown>;
  /** The request fields that switch thinking off (gpt-oss can't: it always reasons). */
  thinkingOffBody?: Record<string, unknown>;
}

/**
 * Groq, free tier, as measured on 2026-12-22: 8,000 tokens per minute and 100 requests
 * per day for every model, and a request bigger than the per-minute limit is refused
 * outright (413). So a prompt may be at most 8,000 − 2,500 output − 500 margin = 5,000.
 * gpt-oss always reasons; at "medium" a full prompt used up to 1,923 output tokens, so
 * 2,000 was too tight. No Llama models were offered; gpt-oss-120b supports strict
 * JSON-schema output. The fallback provider (decision 016).
 */
const GROQ: LlmProvider = {
  name: 'groq',
  baseUrl: 'https://api.groq.com/openai/v1',
  apiKeyEnv: 'GROQ_API_KEY',
  model: 'openai/gpt-oss-120b',
  inputTokens: 8_000 - 2_500 - 500,
  maxOutputTokens: 2_500,
  maxTokensParam: 'max_completion_tokens',
  reasoningEffort: 'medium',
  extraBody: { include_reasoning: false },
};

/**
 * DeepSeek, paid: no rate-limit headers, a 1M-token context. The budget is Day 15's
 * original 12,000: a choice for cost, latency and focus, not a limit.
 * Flash with thinking OFF, measured on ky (Day 16, decision 016): with thinking on, it
 * thought until it hit the output cap on full prompts (4k, 8k, even 16k tokens, 20–115 s)
 * and returned nothing; "low" didn't stop it. With thinking off it caught all seeded bugs,
 * gave the most specific comments, and answered in 0.4–2.6 s. Pro caught the same bugs
 * in 8–58 s.
 */
const DEEPSEEK: LlmProvider = {
  name: 'deepseek',
  baseUrl: 'https://api.deepseek.com',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  model: 'deepseek-flash',
  inputTokens: 12_000,
  // Without thinking, a reply is the JSON alone: a few hundred tokens.
  maxOutputTokens: 4_000,
  maxTokensParam: 'max_tokens',
  reasoningEffort: 'off',
  extraBody: {},
  thinkingOffBody: { thinking: { type: 'disabled' } },
};

export const LLM_PROVIDERS: Record<LlmProviderName, LlmProvider> = {
  groq: GROQ,
  deepseek: DEEPSEEK,
};

export const DEFAULT_LLM_PROVIDER: LlmProviderName = 'deepseek';

/** Low, not 0: reviews should be repeatable, and 0 makes some models loop on repetition. */
export const REVIEW_TEMPERATURE = 0.2;

/** One call; a full prompt usually takes 2–15 s. */
export const LLM_TIMEOUT_MS = 120_000;

/** Attempts per call for 429s and 5xx before giving the error to the job (which retries too). */
export const LLM_ATTEMPTS = 4;

/** Wait for a rate limit in-process up to this long; anything longer (Groq's daily request
 *  limit) fails the attempt, and the review job is postponed until the reset. */
export const MAX_RATE_LIMIT_WAIT_MS = 65_000;
