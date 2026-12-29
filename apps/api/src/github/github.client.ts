import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { GITHUB_API, GITHUB_HEADERS } from './github-api';
import type { GithubPullRequestFile } from '../reviews/diff/changed-files';

// Same shape the Day 1 DTO validates; the capture groups pull out owner and repo.
const GITHUB_REPO_URL =
  /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(\.git)?$/;

/** GET /installation/repositories returns at most this many per page. */
const REPOS_PER_PAGE = 100;

/** The PR files endpoint returns 100 per page and at most 3000 files in all. */
const PR_FILES_PER_PAGE = 100;
const PR_FILES_MAX_PAGES = 30;

/** A pull request as GitHub sees it now (Day 12). */
export interface GithubPullRequest {
  number: number;
  state: 'open' | 'closed';
  draft: boolean;
  headSha: string;
  changedFiles: number;
}

interface GithubPullRequestResponse {
  number: number;
  state: 'open' | 'closed';
  draft?: boolean;
  head: { sha: string };
  changed_files: number;
}

export interface GithubRepo {
  githubRepoId: bigint;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
}

export interface GithubInstallation {
  githubInstallationId: bigint;
  accountLogin: string;
  /** GitHub's account type: 'User', 'Organization' (or 'Enterprise'). */
  accountType: string;
  /** 'all' repos of the account, or only 'selected' ones. */
  repositorySelection: 'all' | 'selected';
  suspendedAt: Date | null;
}

// The subset of GitHub's repository object we use.
interface GithubRepoResponse {
  id: number;
  name: string;
  full_name: string;
  default_branch: string;
  private: boolean;
  owner: { login: string };
}

interface GithubInstallationResponse {
  id: number;
  account: { login: string; type: string } | null;
  repository_selection: 'all' | 'selected';
  suspended_at: string | null;
}

export function parseGithubRepoUrl(url: string): {
  owner: string;
  repo: string;
} {
  const match = GITHUB_REPO_URL.exec(url);
  // "." and ".." pass the character class but would make fetch resolve the path
  // to a different API endpoint (e.g. /repos/../.. → api.github.com/).
  if (
    !match ||
    ['.', '..'].includes(match[1]) ||
    ['.', '..'].includes(match[2])
  ) {
    throw new BadRequestException(
      'Must be a valid GitHub repository URL (e.g. https://github.com/owner/repo)',
    );
  }
  return { owner: match[1], repo: match[2] };
}

function toGithubRepo(gh: GithubRepoResponse): GithubRepo {
  return {
    // res.json() parses gh.id as a JS number, exact only up to 2^53. GitHub's repo IDs
    // are currently far below that, so BigInt() here is safe — but once IDs approach
    // 2^53 we'd need a BigInt-aware JSON parser, because the precision is lost during parsing.
    githubRepoId: BigInt(gh.id),
    owner: gh.owner.login,
    name: gh.name,
    fullName: gh.full_name,
    defaultBranch: gh.default_branch,
    isPrivate: gh.private,
  };
}

const PR_REVIEWS_PER_PAGE = 100;

export interface GithubReview {
  id: bigint;
  body: string;
  commitId: string | null;
}

export interface NewPullRequestReview {
  /** The commit the line numbers refer to: the reviewed head, even if the PR has moved on. */
  commitId: string;
  body: string;
  comments: { path: string; line: number; body: string }[];
}

/** GitHub said no to a write (a 4xx): sending the same request again won't change that. */
export class GithubRefusedError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'GithubRefusedError';
  }
}

/**
 * GitHub REST client: the source of truth for repos and installations. Calls are
 * anonymous (public repos only, 60/hour) unless given a token: an installation token
 * (Day 9) for repo data, or an App JWT for installation data.
 */
@Injectable()
export class GithubClient {
  private readonly logger = new Logger(GithubClient.name);

  /** fetch with our headers; network failures and rate limits become HTTP exceptions. */
  private async request(
    path: string,
    token?: string,
    accept?: string,
    send?: { method: 'POST'; body: unknown },
  ): Promise<Response> {
    let res: Response;
    try {
      // fetch follows GitHub's 301 for renamed/transferred repos, so we get the current name.
      res = await fetch(`${GITHUB_API}${path}`, {
        ...(send && { method: send.method, body: JSON.stringify(send.body) }),
        headers: {
          ...GITHUB_HEADERS,
          ...(accept && { Accept: accept }),
          ...(send && { 'Content-Type': 'application/json' }),
          ...(token && { Authorization: `Bearer ${token}` }),
        },
      });
    } catch (error) {
      this.logger.error(
        `GitHub request failed for ${path}`,
        (error as Error)?.stack,
      );
      throw new BadGatewayException('Could not reach the GitHub API');
    }

    // GitHub signals a rate limit with 403 + remaining=0, or 429.
    if (
      res.status === 429 ||
      (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')
    ) {
      const reset = Number(res.headers.get('x-ratelimit-reset'));
      const retryAt = reset ? new Date(reset * 1000).toISOString() : 'later';
      throw new ServiceUnavailableException(
        `GitHub API rate limit exceeded; retry after ${retryAt}`,
      );
    }
    return res;
  }

  private fail(res: Response, path: string): never {
    this.logger.error(`GitHub returned ${res.status} for ${path}`);
    throw new BadGatewayException(`GitHub API returned ${res.status}`);
  }

  async getRepository(
    owner: string,
    repo: string,
    token?: string,
  ): Promise<GithubRepo> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const res = await this.request(path, token);

    if (res.status === 404) {
      // Private repos also return 404 to anyone without access: GitHub doesn't reveal they exist.
      throw new NotFoundException(
        `GitHub repository ${owner}/${repo} not found`,
      );
    }
    if (!res.ok) this.fail(res, path);
    return toGithubRepo((await res.json()) as GithubRepoResponse);
  }

  /** The installation as GitHub sees it *now*, or null if it no longer exists. Needs an App JWT. */
  async getInstallation(
    githubInstallationId: bigint,
    appJwt: string,
  ): Promise<GithubInstallation | null> {
    const path = `/app/installations/${githubInstallationId}`;
    const res = await this.request(path, appJwt);

    if (res.status === 404) return null;
    if (!res.ok) this.fail(res, path);

    const gh = (await res.json()) as GithubInstallationResponse;
    return {
      githubInstallationId: BigInt(gh.id),
      accountLogin: gh.account?.login ?? 'unknown',
      accountType: gh.account?.type ?? 'User',
      repositorySelection: gh.repository_selection,
      suspendedAt: gh.suspended_at ? new Date(gh.suspended_at) : null,
    };
  }

  /** Every repo the installation can access, all pages. Needs that installation's token. */
  async listInstallationRepositories(
    installationToken: string,
  ): Promise<GithubRepo[]> {
    const repos: GithubRepo[] = [];
    for (let page = 1; ; page++) {
      const path = `/installation/repositories?per_page=${REPOS_PER_PAGE}&page=${page}`;
      const res = await this.request(path, installationToken);
      if (!res.ok) this.fail(res, path);

      const body = (await res.json()) as {
        total_count: number;
        repositories: GithubRepoResponse[];
      };
      repos.push(...body.repositories.map(toGithubRepo));
      if (
        body.repositories.length < REPOS_PER_PAGE ||
        repos.length >= body.total_count
      )
        return repos;
    }
  }

  /** The PR's current state; null if it doesn't exist (or the token can't see it). */
  async getPullRequest(
    owner: string,
    repo: string,
    number: number,
    token: string,
  ): Promise<GithubPullRequest | null> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`;
    const res = await this.request(path, token);
    if (res.status === 404) return null;
    if (!res.ok) this.fail(res, path);

    const pr = (await res.json()) as GithubPullRequestResponse;
    return {
      number: pr.number,
      state: pr.state,
      draft: pr.draft ?? false,
      headSha: pr.head.sha,
      changedFiles: pr.changed_files,
    };
  }

  /** The PR's changed files with their patches, all pages (GitHub stops at 3000 files). */
  async listPullRequestFiles(
    owner: string,
    repo: string,
    number: number,
    token: string,
  ): Promise<GithubPullRequestFile[]> {
    const files: GithubPullRequestFile[] = [];
    for (let page = 1; page <= PR_FILES_MAX_PAGES; page++) {
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/files?per_page=${PR_FILES_PER_PAGE}&page=${page}`;
      const res = await this.request(path, token);
      if (!res.ok) this.fail(res, path);

      const batch = (await res.json()) as GithubPullRequestFile[];
      files.push(...batch);
      if (batch.length < PR_FILES_PER_PAGE) break;
    }
    return files;
  }

  /** Every review on the PR, all pages, oldest first (Day 18: finding one we already posted). */
  async listPullRequestReviews(
    owner: string,
    repo: string,
    number: number,
    token: string,
  ): Promise<GithubReview[]> {
    const reviews: GithubReview[] = [];
    for (let page = 1; ; page++) {
      const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/reviews?per_page=${PR_REVIEWS_PER_PAGE}&page=${page}`;
      const res = await this.request(path, token);
      if (!res.ok) this.fail(res, path);

      const batch = (await res.json()) as {
        id: number;
        body: string | null;
        commit_id: string | null;
      }[];
      reviews.push(
        ...batch.map((r) => ({
          id: BigInt(r.id),
          body: r.body ?? '',
          commitId: r.commit_id,
        })),
      );
      if (batch.length < PR_REVIEWS_PER_PAGE) return reviews;
    }
  }

  /**
   * Posts one review with its line comments (Day 18). Always event COMMENT: the App never
   * approves or requests changes. A refusal (4xx: 422 a comment GitHub can't place, 403 a
   * missing permission, 404 the PR is gone) throws GithubRefusedError with GitHub's reason;
   * a 5xx throws BadGatewayException, after which the review may exist anyway.
   */
  async createPullRequestReview(
    owner: string,
    repo: string,
    number: number,
    review: NewPullRequestReview,
    token: string,
  ): Promise<bigint> {
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}/reviews`;
    const res = await this.request(path, token, undefined, {
      method: 'POST',
      body: {
        commit_id: review.commitId,
        event: 'COMMENT',
        body: review.body,
        comments: review.comments.map((c) => ({
          path: c.path,
          line: c.line,
          side: 'RIGHT',
          body: c.body,
        })),
      },
    });
    if (res.status >= 400 && res.status < 500) {
      const detail = (await res.json().catch(() => ({}))) as {
        message?: string;
        errors?: unknown[];
      };
      const reason = [
        detail.message,
        ...(detail.errors ?? []).map((e) =>
          typeof e === 'string' ? e : JSON.stringify(e),
        ),
      ]
        .filter(Boolean)
        .join('; ')
        .slice(0, 500);
      this.logger.warn(
        `GitHub refused the review for ${path}: ${res.status} ${reason}`,
      );
      throw new GithubRefusedError(
        res.status,
        reason || `GitHub returned ${res.status}`,
      );
    }
    if (!res.ok) this.fail(res, path);
    return BigInt(((await res.json()) as { id: number }).id);
  }

  /**
   * A file's text at a commit, or null if it doesn't exist there (Day 13). Works for a
   * fork PR's head commit too: GitHub keeps PR heads reachable in the base repo. The raw
   * media type returns the bytes as they are (the JSON form base64-encodes them and stops at 1 MB).
   */
  async getFileContent(
    owner: string,
    repo: string,
    filePath: string,
    ref: string,
    token?: string,
  ): Promise<string | null> {
    const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
    const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`;
    const res = await this.request(
      path,
      token,
      'application/vnd.github.raw+json',
    );
    if (res.status === 404) return null;
    if (!res.ok) this.fail(res, path);
    return res.text();
  }
}
