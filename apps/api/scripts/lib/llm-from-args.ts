import { LlmClient } from '../../src/llm/llm.client';
import {
  DEFAULT_LLM_PROVIDER,
  LLM_PROVIDERS,
  type LlmProvider,
  type LlmProviderName,
} from '../../src/llm/llm.config';

/** `--provider groq|deepseek` (default LLM_PROVIDER, then DEFAULT_LLM_PROVIDER), `--model <id>`,
 *  `--effort low|medium|high` and `--max-output <tokens>` to try other settings. */
export function llmFromArgs(args: string[]): {
  provider: LlmProvider;
  /** Created on demand: needs the provider's key. */
  client: () => LlmClient;
  model: string;
  consumed: Set<number>;
} {
  const consumed = new Set<number>();
  const value = (flag: string) => {
    const at = args.indexOf(flag);
    if (at < 0) return undefined;
    consumed.add(at).add(at + 1);
    return args[at + 1];
  };
  const name = (value('--provider') ??
    process.env.LLM_PROVIDER ??
    DEFAULT_LLM_PROVIDER) as LlmProviderName;
  const provider = LLM_PROVIDERS[name];
  if (!provider)
    throw new Error(
      `Unknown provider "${name}": ${Object.keys(LLM_PROVIDERS).join(', ')}`,
    );
  const effort = value('--effort') as
    LlmProvider['reasoningEffort'] | undefined;
  const maxOut = value('--max-output');
  const tuned: LlmProvider = {
    ...provider,
    ...(effort && { reasoningEffort: effort }),
    ...(maxOut && { maxOutputTokens: Number(maxOut) }),
  };
  const client = () => new LlmClient(tuned, process.env[tuned.apiKeyEnv] ?? '');
  return {
    provider: tuned,
    client,
    model: value('--model') ?? provider.model,
    consumed,
  };
}
