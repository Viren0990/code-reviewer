import {
  InstallationTokenCache,
  TOKEN_REFRESH_MARGIN_MS,
  type InstallationToken,
} from './installation-token-cache';

const HOUR = 60 * 60 * 1000;

describe('InstallationTokenCache', () => {
  let now: number;
  let issued: number;
  let fetchToken: jest.Mock<Promise<InstallationToken>, [string]>;
  let cache: InstallationTokenCache;

  beforeEach(() => {
    now = Date.parse('2026-12-21T10:00:00Z');
    issued = 0;
    // Like GitHub: each call issues a new token, valid for an hour from "now".
    fetchToken = jest.fn((id: string) =>
      Promise.resolve({
        token: `${id}-token-${++issued}`,
        expiresAt: new Date(now + HOUR),
      }),
    );
    cache = new InstallationTokenCache(fetchToken, () => now);
  });

  it('reuses a token while it has more than the margin left', async () => {
    expect(await cache.get('1')).toBe('1-token-1');
    now += HOUR - TOKEN_REFRESH_MARGIN_MS - 1000; // 54 min later
    expect(await cache.get('1')).toBe('1-token-1');
    expect(fetchToken).toHaveBeenCalledTimes(1);
  });

  it('renews a token inside the last 5 minutes, before it actually expires', async () => {
    await cache.get('1');
    now += HOUR - TOKEN_REFRESH_MARGIN_MS + 1000; // 4 min before expiry
    expect(await cache.get('1')).toBe('1-token-2');
  });

  it('keeps one token per installation', async () => {
    expect(await cache.get('1')).toBe('1-token-1');
    expect(await cache.get('2')).toBe('2-token-2');
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it('shares one request between callers who ask at the same time', async () => {
    const tokens = await Promise.all([
      cache.get('1'),
      cache.get('1'),
      cache.get('1'),
    ]);
    expect(tokens).toEqual(['1-token-1', '1-token-1', '1-token-1']);
    expect(fetchToken).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failure: the next call tries again', async () => {
    fetchToken.mockRejectedValueOnce(new Error('GitHub is down'));
    await expect(cache.get('1')).rejects.toThrow('GitHub is down');
    expect(await cache.get('1')).toBe('1-token-1');
  });

  it('asks for a new token after invalidate (uninstalled, suspended, rejected)', async () => {
    await cache.get('1');
    cache.invalidate('1');
    expect(await cache.get('1')).toBe('1-token-2');
  });
});
