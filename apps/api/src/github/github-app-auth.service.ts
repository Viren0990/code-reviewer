import {
  BadGatewayException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { KeyObject } from 'node:crypto';
import { EnvironmentVariables } from '../env.validation';
import { createAppJwt, parsePrivateKey } from './app-jwt';
import { GITHUB_API, GITHUB_HEADERS } from './github-api';
import {
  InstallationTokenCache,
  type InstallationToken,
} from './installation-token-cache';

/**
 * GitHub won't issue a token for this installation: it was deleted (404) or suspended
 * (403). Retrying can't help, so callers treat it as a permanent failure.
 */
export class InstallationUnavailableError extends Error {
  constructor(
    readonly githubInstallationId: string,
    readonly reason: 'deleted' | 'suspended',
  ) {
    super(`GitHub App installation ${githubInstallationId} is ${reason}`);
    this.name = 'InstallationUnavailableError';
  }
}

/** The subset of GET /app we use. */
export interface GithubAppInfo {
  id: number;
  slug: string;
  name: string;
  owner: { login: string } | null;
  permissions: Record<string, string>;
  events: string[];
  installations_count?: number;
}

/**
 * The App's credentials. Day 7: App JWTs, the App's own identity. Day 9: installation
 * tokens, traded for a JWT, which are what actually read repos and post reviews.
 */
@Injectable()
export class GithubAppAuth {
  private readonly logger = new Logger(GithubAppAuth.name);
  private readonly appId: string;
  private readonly privateKey: KeyObject;
  private readonly tokens = new InstallationTokenCache((id) =>
    this.requestInstallationToken(id),
  );

  constructor(config: ConfigService<EnvironmentVariables, true>) {
    this.appId = config.getOrThrow('GITHUB_APP_ID');
    // Parsed once: the key object stays in memory, the string isn't re-read per request.
    this.privateKey = parsePrivateKey(config.getOrThrow('GITHUB_PRIVATE_KEY'));
  }

  /** A fresh JWT. Cheap (one RSA signature, ~1 ms), so it's made per use, never stored. */
  createAppJwt(): string {
    return createAppJwt(this.appId, this.privateKey);
  }

  /**
   * A token that acts on the installation's repos: clone, read PRs, post reviews. Valid for
   * an hour; cached and renewed 5 minutes early. Never log it, and never put it in a URL.
   */
  getInstallationToken(githubInstallationId: bigint | string): Promise<string> {
    return this.tokens.get(String(githubInstallationId));
  }

  invalidateInstallationToken(githubInstallationId: bigint | string): void {
    this.tokens.invalidate(String(githubInstallationId));
  }

  /** POST /app/installations/{id}/access_tokens, authenticated with an App JWT. */
  private async requestInstallationToken(
    githubInstallationId: string,
  ): Promise<InstallationToken> {
    let res: Response;
    try {
      res = await fetch(
        `${GITHUB_API}/app/installations/${githubInstallationId}/access_tokens`,
        {
          method: 'POST',
          headers: {
            ...GITHUB_HEADERS,
            Authorization: `Bearer ${this.createAppJwt()}`,
          },
        },
      );
    } catch (error) {
      this.logger.error(
        'GitHub request failed for an installation token',
        (error as Error)?.stack,
      );
      throw new BadGatewayException('Could not reach the GitHub API');
    }

    // 403 also means "rate limited", which is temporary: check that first.
    if (
      res.status === 429 ||
      (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')
    ) {
      throw new ServiceUnavailableException(
        'GitHub API rate limit exceeded while requesting an installation token',
      );
    }
    if (res.status === 404)
      throw new InstallationUnavailableError(githubInstallationId, 'deleted');
    if (res.status === 403)
      throw new InstallationUnavailableError(githubInstallationId, 'suspended');
    if (!res.ok) {
      throw new BadGatewayException(
        `GitHub API returned ${res.status} for an installation token`,
      );
    }

    const body = (await res.json()) as { token: string; expires_at: string };
    this.logger.log(
      `New token for installation ${githubInstallationId}, valid until ${body.expires_at}`,
    );
    return { token: body.token, expiresAt: new Date(body.expires_at) };
  }

  /** GET /app: the App as GitHub sees it. Proves the ID and key belong together. */
  async getApp(): Promise<GithubAppInfo> {
    let res: Response;
    try {
      res = await fetch(`${GITHUB_API}/app`, {
        headers: {
          ...GITHUB_HEADERS,
          Authorization: `Bearer ${this.createAppJwt()}`,
        },
      });
    } catch (error) {
      this.logger.error(
        'GitHub request failed for GET /app',
        (error as Error)?.stack,
      );
      throw new BadGatewayException('Could not reach the GitHub API');
    }

    if (res.status === 401) {
      // Wrong App ID for this key, a key that was deleted on GitHub, or a badly wrong clock.
      throw new Error(
        `GitHub rejected the App JWT (401): ${await res.text()}. Check GITHUB_APP_ID matches the key, and the system clock.`,
      );
    }
    if (!res.ok) {
      throw new BadGatewayException(
        `GitHub API returned ${res.status} for GET /app`,
      );
    }
    return (await res.json()) as GithubAppInfo;
  }
}
