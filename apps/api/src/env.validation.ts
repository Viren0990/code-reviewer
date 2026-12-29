import { plainToInstance } from 'class-transformer';
import { parsePrivateKey } from './github/app-jwt';
import {
  DEFAULT_LLM_PROVIDER,
  LLM_PROVIDERS,
  type LlmProviderName,
} from './llm/llm.config';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

export class EnvironmentVariables {
  // ── Database ──────────────────────────────────────────────
  @IsString()
  @IsNotEmpty()
  @Matches(/^postgres(ql)?:\/\//, {
    message: 'DATABASE_URL must start with postgres:// or postgresql://',
  })
  DATABASE_URL: string;

  // ── Redis ─────────────────────────────────────────────────
  @IsString()
  @IsNotEmpty()
  REDIS_HOST: string;

  @IsInt()
  @Min(1)
  @Max(65535)
  @IsNotEmpty()
  REDIS_PORT: number;

  // ── LLM (Day 16) ─────────────────────────────────────────
  // Which provider reviews; only its key is required (checked in validate()).
  @IsOptional()
  @IsIn(Object.keys(LLM_PROVIDERS), {
    message: `LLM_PROVIDER must be one of: ${Object.keys(LLM_PROVIDERS).join(', ')}`,
  })
  LLM_PROVIDER?: LlmProviderName;

  @IsOptional()
  @IsString()
  GROQ_API_KEY?: string;

  @IsOptional()
  @IsString()
  DEEPSEEK_API_KEY?: string;

  // ── App ───────────────────────────────────────────────────
  @IsInt()
  @Min(1)
  @Max(65535)
  API_PORT: number;

  // ── GitHub App (Day 7) ───────────────────────────────────
  // Required: without them the App can't authenticate or verify webhooks.
  // A string, not a number: it only ever goes into a JWT claim and a URL.
  @IsString()
  @Matches(/^\d+$/, {
    message:
      'GITHUB_APP_ID must be the numeric App ID from the App settings page',
  })
  GITHUB_APP_ID: string;

  // The .pem file on one line, line breaks written as \n. Checked further in validate().
  @IsString()
  @Matches(/-----BEGIN (RSA )?PRIVATE KEY-----/, {
    message:
      'GITHUB_PRIVATE_KEY must be the PEM private key downloaded from the App settings page',
  })
  GITHUB_PRIVATE_KEY: string;

  // Used to verify webhook signatures (Day 8). Short secrets can be brute-forced.
  @IsString()
  @MinLength(32, {
    message:
      'GITHUB_WEBHOOK_SECRET must be at least 32 characters (openssl rand -hex 32)',
  })
  GITHUB_WEBHOOK_SECRET: string;
}

export function validate(config: Record<string, unknown>) {
  const validatedConfig = plainToInstance(EnvironmentVariables, config, {
    enableImplicitConversion: true,
  });

  const errors = validateSync(validatedConfig, {
    skipMissingProperties: false,
  });

  const messages = errors.map(
    (e) => `  ${e.property}: ${Object.values(e.constraints ?? {}).join(', ')}`,
  );

  // A key can look like PEM and still be broken (truncated, wrong line breaks). Parse it
  // now so the app refuses to start, instead of failing on the first GitHub call.
  if (!errors.some((e) => e.property === 'GITHUB_PRIVATE_KEY')) {
    try {
      parsePrivateKey(validatedConfig.GITHUB_PRIVATE_KEY);
    } catch (error) {
      messages.push(`  ${(error as Error).message}`); // already names GITHUB_PRIVATE_KEY
    }
  }

  // The chosen provider's key must be there; the other one may be missing.
  if (!errors.some((e) => e.property === 'LLM_PROVIDER')) {
    const provider =
      LLM_PROVIDERS[validatedConfig.LLM_PROVIDER ?? DEFAULT_LLM_PROVIDER];
    if (!validatedConfig[provider.apiKeyEnv]?.trim()) {
      messages.push(
        `  ${provider.apiKeyEnv}: required for LLM_PROVIDER=${provider.name}`,
      );
    }
  }

  if (messages.length > 0) {
    throw new Error(`\nEnvironment validation failed:\n${messages.join('\n')}`);
  }

  return validatedConfig;
}
