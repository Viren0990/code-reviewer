import { Injectable, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvironmentVariables } from '../env.validation';
import type { ReviewContext } from '../review-context/build-review-context';
import { reviewTokenCounter } from '../review-context/review-tokens';
import { LlmClient } from './llm.client';
import {
  DEFAULT_LLM_PROVIDER,
  LLM_PROVIDERS,
  type LlmProviderName,
} from './llm.config';
import { generateReview, type GeneratedReview } from './llm-reviewer';

/** generateReview with the configured provider and the review tokenizer (Day 16). */
@Injectable()
export class LlmReviewer {
  constructor(private readonly llm: LlmClient) {}

  /** How big each review prompt may be for this provider (Day 15's builder fills up to it). */
  get inputTokens(): number {
    return this.llm.provider.inputTokens;
  }

  async review(context: ReviewContext): Promise<GeneratedReview> {
    return generateReview(this.llm, context, await reviewTokenCounter());
  }
}

@Module({
  providers: [
    {
      provide: LlmClient,
      inject: [ConfigService],
      // One client per process, so its view of the per-minute token budget is shared.
      useFactory: (config: ConfigService<EnvironmentVariables, true>) => {
        const name: LlmProviderName =
          config.get('LLM_PROVIDER', { infer: true }) ?? DEFAULT_LLM_PROVIDER;
        const provider = LLM_PROVIDERS[name];
        // validate() already checked this key is set for the chosen provider.
        return new LlmClient(
          provider,
          config.getOrThrow<string>(provider.apiKeyEnv),
        );
      },
    },
    LlmReviewer,
  ],
  exports: [LlmReviewer],
})
export class LlmModule {}
