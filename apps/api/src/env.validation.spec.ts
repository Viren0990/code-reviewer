// Nest loads this before anything else; a standalone test must too (class-transformer reads decorator metadata).
import 'reflect-metadata';
import { generateKeyPairSync } from 'node:crypto';
import { validate } from './env.validation';

const pem = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  REDIS_HOST: 'localhost',
  REDIS_PORT: '6379',
  DEEPSEEK_API_KEY: 'key',
  API_PORT: '3001',
  GITHUB_APP_ID: '123456',
  GITHUB_PRIVATE_KEY: pem.split('\n').join('\\n'),
  GITHUB_WEBHOOK_SECRET: 'a'.repeat(64),
};

describe('validate: GitHub App config (Day 7)', () => {
  it('accepts a complete config', () => {
    expect(() => validate(valid)).not.toThrow();
  });

  it.each(['GITHUB_APP_ID', 'GITHUB_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET'])(
    'refuses to start without %s',
    (key) => {
      const config: Record<string, unknown> = { ...valid };
      delete config[key];
      expect(() => validate(config)).toThrow(key);
    },
  );

  it('rejects a key that looks like PEM but does not parse', () => {
    const broken = { ...valid, GITHUB_PRIVATE_KEY: pem.split('\n').join('/n') };
    expect(() => validate(broken)).toThrow(
      /GITHUB_PRIVATE_KEY is not a valid PEM/,
    );
  });

  it('rejects a short webhook secret and a non-numeric App ID', () => {
    expect(() =>
      validate({ ...valid, GITHUB_WEBHOOK_SECRET: 'secret' }),
    ).toThrow(/at least 32/);
    expect(() => validate({ ...valid, GITHUB_APP_ID: 'my-app' })).toThrow(
      /numeric App ID/,
    );
  });
});

describe('validate: LLM provider (Day 16)', () => {
  it("requires only the chosen provider's key (DeepSeek by default)", () => {
    const { DEEPSEEK_API_KEY: _, ...noKey } = valid;
    expect(() => validate(noKey)).toThrow(
      'DEEPSEEK_API_KEY: required for LLM_PROVIDER=deepseek',
    );
    expect(() =>
      validate({ ...noKey, LLM_PROVIDER: 'groq', GROQ_API_KEY: 'gsk_x' }),
    ).not.toThrow();
    expect(() => validate({ ...valid, LLM_PROVIDER: 'groq' })).toThrow(
      'GROQ_API_KEY: required for LLM_PROVIDER=groq',
    );
  });

  it('rejects an unknown provider and a blank key', () => {
    expect(() => validate({ ...valid, LLM_PROVIDER: 'openai' })).toThrow(
      'LLM_PROVIDER must be one of: groq, deepseek',
    );
    expect(() => validate({ ...valid, DEEPSEEK_API_KEY: '  ' })).toThrow(
      'DEEPSEEK_API_KEY: required',
    );
  });
});
