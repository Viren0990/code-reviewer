import { createPrivateKey, sign, type KeyObject } from 'node:crypto';

// Authenticating *as the GitHub App* (Day 7, decision 007). Pure functions: no Nest,
// no network, so they're unit-tested without GitHub.

/** Backdate `iat` so a server clock slightly ahead of GitHub's doesn't issue a token "from the future". */
export const JWT_CLOCK_SKEW_SECONDS = 60;

/** GitHub rejects an App JWT whose `exp` is more than 10 minutes ahead. 9 leaves margin. */
export const JWT_LIFETIME_SECONDS = 9 * 60;

export interface AppJwtClaims {
  /** Issuer: the App ID. */
  iss: string;
  /** Issued at, in seconds since 1970. */
  iat: number;
  /** Expires at, in seconds since 1970. */
  exp: number;
}

/**
 * Turns the GITHUB_PRIVATE_KEY value into a key object. A PEM key spans many lines, so
 * .env stores it on one line with `\n` escapes; dotenv expands them inside double
 * quotes, but not every loader does (Docker's --env-file doesn't), so expand them here too.
 * Parsing once, at startup, means a broken key fails fast instead of on the first webhook.
 */
export function parsePrivateKey(raw: string): KeyObject {
  try {
    const key = createPrivateKey(raw.replace(/\\n/g, '\n'));
    if (key.asymmetricKeyType !== 'rsa') {
      throw new Error(`expected an RSA key, got ${key.asymmetricKeyType}`);
    }
    return key;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `GITHUB_PRIVATE_KEY is not a valid PEM private key (${reason}). ` +
        'Paste the whole .pem file on one line with each line break written as \\n.',
    );
  }
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

export function appJwtClaims(
  appId: string,
  now: Date = new Date(),
): AppJwtClaims {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  return {
    iss: appId,
    iat: nowSeconds - JWT_CLOCK_SKEW_SECONDS,
    exp: nowSeconds + JWT_LIFETIME_SECONDS,
  };
}

/**
 * A JWT that proves "I am this GitHub App": header.payload.signature, each part
 * base64url-encoded, signed with RS256 (RSA + SHA-256) using the App's private key.
 * GitHub verifies it with the public key it kept when the key was generated.
 */
export function createAppJwt(
  appId: string,
  privateKey: KeyObject,
  now: Date = new Date(),
): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify(appJwtClaims(appId, now)));
  const signingInput = `${header}.${payload}`;
  const signature = sign('sha256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${base64url(signature)}`;
}
