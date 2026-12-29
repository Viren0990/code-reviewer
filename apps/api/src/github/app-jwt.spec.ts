import { generateKeyPairSync, verify } from 'node:crypto';
import {
  appJwtClaims,
  createAppJwt,
  JWT_CLOCK_SKEW_SECONDS,
  parsePrivateKey,
} from './app-jwt';

// A throwaway key pair: the test never touches the real App key.
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >;
}

describe('createAppJwt', () => {
  const now = new Date('2026-12-21T10:00:00Z');
  const nowSeconds = now.getTime() / 1000;
  const jwt = createAppJwt('123456', privateKey, now);
  const [header, payload, signature] = jwt.split('.');

  it('has three base64url parts and an RS256 header', () => {
    expect(jwt.split('.')).toHaveLength(3);
    expect(jwt).not.toMatch(/[+/=]/); // base64url, not base64
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
  });

  it('names the App as issuer, backdates iat for clock skew, and lives at most 10 minutes', () => {
    const claims = decode(payload);
    expect(claims.iss).toBe('123456');
    expect(claims.iat).toBe(nowSeconds - JWT_CLOCK_SKEW_SECONDS);
    expect(claims.exp as number).toBeGreaterThan(nowSeconds);
    expect((claims.exp as number) - (claims.iat as number)).toBeLessThanOrEqual(
      600,
    );
    expect((claims.exp as number) - nowSeconds).toBeLessThanOrEqual(600);
  });

  it('is signed with the private key: the public key verifies it', () => {
    const valid = verify(
      'sha256',
      Buffer.from(`${header}.${payload}`),
      publicKey,
      Buffer.from(signature, 'base64url'),
    );
    expect(valid).toBe(true);
  });

  it('fails verification if anyone changes the payload', () => {
    const forged = Buffer.from(
      JSON.stringify({ ...appJwtClaims('999', now) }),
    ).toString('base64url');
    const valid = verify(
      'sha256',
      Buffer.from(`${header}.${forged}`),
      publicKey,
      Buffer.from(signature, 'base64url'),
    );
    expect(valid).toBe(false);
  });
});

describe('parsePrivateKey', () => {
  it('accepts the key with real line breaks', () => {
    expect(parsePrivateKey(pem).asymmetricKeyType).toBe('rsa');
  });

  it('accepts the key on one line with \\n escapes, as .env stores it', () => {
    expect(parsePrivateKey(pem.split('\n').join('\\n')).asymmetricKeyType).toBe(
      'rsa',
    );
  });

  it('rejects line breaks written as /n with a message that says how to fix it', () => {
    expect(() => parsePrivateKey(pem.split('\n').join('/n'))).toThrow(
      /written as \\n/,
    );
  });

  it('rejects a non-RSA key', () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(() => parsePrivateKey(ec)).toThrow(/expected an RSA key/);
  });
});
