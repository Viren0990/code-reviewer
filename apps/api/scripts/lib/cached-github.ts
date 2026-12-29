import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GithubClient } from '../../src/github/github.client';

const CACHE_DIR = path.join(os.tmpdir(), 'review-context-cache');

/** Dev only: GitHub responses cached by call, so iterating on retrieval doesn't burn the rate limit. */
export class CachedGithubClient extends GithubClient {
  private async cached<T>(key: unknown[], load: () => Promise<T>): Promise<T> {
    const file = path.join(
      CACHE_DIR,
      crypto.createHash('sha256').update(JSON.stringify(key)).digest('hex') +
        '.json',
    );
    if (fs.existsSync(file))
      return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
    const value = await load();
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
    return value;
  }
  // The PR itself isn't cached: its head moves. Its files and file contents are keyed by commit.
  listPullRequestFiles(o: string, r: string, n: number, t: string) {
    return this.cached(['files', o, r, n, process.env.HEAD_FOR_CACHE], () =>
      super.listPullRequestFiles(o, r, n, t),
    );
  }
  getFileContent(o: string, r: string, p: string, ref: string, t?: string) {
    return this.cached(['content', o, r, p, ref], () =>
      super.getFileContent(o, r, p, ref, t),
    );
  }
}
