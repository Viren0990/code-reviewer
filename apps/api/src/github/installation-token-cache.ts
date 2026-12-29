// Caching installation tokens (Day 9, decision 009). Plain class: the fetch function and
// the clock are passed in, so it's tested without GitHub and without waiting an hour.

export interface InstallationToken {
  token: string;
  expiresAt: Date;
}

/** Renew this long before expiry, so a token never runs out in the middle of a clone. */
export const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

interface Entry {
  promise: Promise<InstallationToken>;
  /** Unknown (null) until the request finishes. */
  expiresAtMs: number | null;
}

/**
 * One token per installation, shared by every job in this process. An installation token
 * costs a GitHub API call and lasts an hour, so asking for a new one per clone would waste
 * the rate limit. Concurrent callers share one in-flight request instead of each making their own.
 */
export class InstallationTokenCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly fetchToken: (
      installationId: string,
    ) => Promise<InstallationToken>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(installationId: string): Promise<string> {
    let entry = this.entries.get(installationId);
    if (!entry || !this.isUsable(entry)) {
      entry = this.request(installationId);
    }
    return (await entry.promise).token;
  }

  /** Forget a token: the installation was deleted or suspended, or GitHub rejected it. */
  invalidate(installationId: string): void {
    this.entries.delete(installationId);
  }

  /** A request in flight is usable (wait for it); a finished one only until the margin. */
  private isUsable(entry: Entry): boolean {
    return (
      entry.expiresAtMs === null ||
      entry.expiresAtMs - this.now() > TOKEN_REFRESH_MARGIN_MS
    );
  }

  private request(installationId: string): Entry {
    const entry: Entry = {
      promise: this.fetchToken(installationId),
      expiresAtMs: null,
    };
    this.entries.set(installationId, entry);

    entry.promise.then(
      (token) => {
        entry.expiresAtMs = token.expiresAt.getTime();
      },
      () => {
        // Never cache a failure: the next caller tries again. Only remove *this* entry;
        // a newer request may already have replaced it.
        if (this.entries.get(installationId) === entry)
          this.entries.delete(installationId);
      },
    );
    return entry;
  }
}
