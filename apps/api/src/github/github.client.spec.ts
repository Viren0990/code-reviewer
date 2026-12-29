import {
  BadGatewayException,
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  GithubClient,
  GithubRefusedError,
  parseGithubRepoUrl,
} from './github.client';

describe('parseGithubRepoUrl', () => {
  it('extracts owner and repo, with or without .git', () => {
    expect(
      parseGithubRepoUrl('https://github.com/octocat/Spoon-Knife'),
    ).toEqual({
      owner: 'octocat',
      repo: 'Spoon-Knife',
    });
    expect(parseGithubRepoUrl('https://github.com/vercel/next.js.git')).toEqual(
      {
        owner: 'vercel',
        repo: 'next.js',
      },
    );
  });

  it('rejects path-traversal segments', () => {
    expect(() => parseGithubRepoUrl('https://github.com/../..')).toThrow(
      BadRequestException,
    );
    expect(() => parseGithubRepoUrl('https://github.com/owner/..')).toThrow(
      BadRequestException,
    );
  });
});

describe('GithubClient', () => {
  const client = new GithubClient();
  const fetchMock = jest.spyOn(global, 'fetch');

  afterAll(() => fetchMock.mockRestore());

  const respond = (
    status: number,
    body: unknown = {},
    headers: Record<string, string> = {},
  ) =>
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(body), { status, headers }),
    );

  it('maps the GitHub response to our fields', async () => {
    respond(200, {
      id: 1300192,
      name: 'Spoon-Knife',
      full_name: 'octocat/Spoon-Knife',
      default_branch: 'main',
      private: false,
      owner: { login: 'octocat' },
    });

    await expect(
      client.getRepository('octocat', 'Spoon-Knife'),
    ).resolves.toEqual({
      githubRepoId: BigInt(1300192),
      owner: 'octocat',
      name: 'Spoon-Knife',
      fullName: 'octocat/Spoon-Knife',
      defaultBranch: 'main',
      isPrivate: false,
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://api.github.com/repos/octocat/Spoon-Knife',
      expect.anything(),
    );
  });

  it('404 → NotFoundException', async () => {
    respond(404);
    await expect(client.getRepository('nope', 'x')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('rate limit (403 with remaining=0, or 429) → ServiceUnavailableException', async () => {
    respond(
      403,
      {},
      { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1760000000' },
    );
    await expect(client.getRepository('a', 'b')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );

    respond(429);
    await expect(client.getRepository('a', 'b')).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('other errors and network failures → BadGatewayException', async () => {
    respond(500);
    await expect(client.getRepository('a', 'b')).rejects.toBeInstanceOf(
      BadGatewayException,
    );

    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(client.getRepository('a', 'b')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });

  it('sends a token when given one (Day 9)', async () => {
    respond(200, {
      id: 1,
      name: 'r',
      full_name: 'o/r',
      default_branch: 'main',
      private: true,
      owner: { login: 'o' },
    });
    await client.getRepository('o', 'r', 'ghs_token');
    const init = fetchMock.mock.lastCall?.[1] as {
      headers: Record<string, string>;
    };
    expect(init.headers.Authorization).toBe('Bearer ghs_token');
  });

  it('getInstallation: maps the installation, or null when GitHub says 404 (Day 10)', async () => {
    respond(200, {
      id: 555,
      account: { login: 'viren', type: 'User' },
      repository_selection: 'selected',
      suspended_at: null,
    });
    await expect(client.getInstallation(BigInt(555), 'jwt')).resolves.toEqual({
      githubInstallationId: BigInt(555),
      accountLogin: 'viren',
      accountType: 'User',
      repositorySelection: 'selected',
      suspendedAt: null,
    });

    respond(404);
    await expect(
      client.getInstallation(BigInt(555), 'jwt'),
    ).resolves.toBeNull();
  });

  it('listInstallationRepositories: follows pages until it has them all', async () => {
    const page = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: from + i,
        name: `r${from + i}`,
        full_name: `o/r${from + i}`,
        default_branch: 'main',
        private: false,
        owner: { login: 'o' },
      }));
    respond(200, { total_count: 150, repositories: page(1, 100) });
    respond(200, { total_count: 150, repositories: page(101, 50) });

    const repos = await client.listInstallationRepositories('ghs_token');

    expect(repos).toHaveLength(150);
    expect(repos[149].fullName).toBe('o/r150');
    expect(fetchMock.mock.calls.slice(-2).map((call) => call[0])).toEqual([
      'https://api.github.com/installation/repositories?per_page=100&page=1',
      'https://api.github.com/installation/repositories?per_page=100&page=2',
    ]);
  });

  it('getPullRequest: maps the PR, or null when GitHub says 404 (Day 12)', async () => {
    respond(200, {
      number: 7,
      state: 'open',
      draft: true,
      head: { sha: 'abc' },
      changed_files: 3,
    });
    await expect(
      client.getPullRequest('o', 'r', 7, 'ghs_token'),
    ).resolves.toEqual({
      number: 7,
      state: 'open',
      draft: true,
      headSha: 'abc',
      changedFiles: 3,
    });
    expect(fetchMock.mock.lastCall?.[0]).toBe(
      'https://api.github.com/repos/o/r/pulls/7',
    );

    respond(404);
    await expect(
      client.getPullRequest('o', 'r', 7, 'ghs_token'),
    ).resolves.toBeNull();
  });

  it('listPullRequestFiles: follows pages until a short one', async () => {
    const files = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        filename: `f${i}`,
        status: 'modified',
        additions: 1,
        deletions: 0,
      }));
    respond(200, files(100));
    respond(200, files(3));

    await expect(
      client.listPullRequestFiles('o', 'r', 7, 'ghs_token'),
    ).resolves.toHaveLength(103);
    expect(fetchMock.mock.calls.slice(-2).map((call) => call[0])).toEqual([
      'https://api.github.com/repos/o/r/pulls/7/files?per_page=100&page=1',
      'https://api.github.com/repos/o/r/pulls/7/files?per_page=100&page=2',
    ]);
  });

  it('getFileContent: raw text at a commit, null when missing (Day 13)', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('export const a = 1;\n', { status: 200 }),
    );
    await expect(
      client.getFileContent('o', 'r', 'src/a b.ts', 'abc123', 'ghs_token'),
    ).resolves.toBe('export const a = 1;\n');
    const [url, init] = fetchMock.mock.lastCall as [
      string,
      { headers: Record<string, string> },
    ];
    expect(url).toBe(
      'https://api.github.com/repos/o/r/contents/src/a%20b.ts?ref=abc123',
    );
    expect(init.headers.Accept).toBe('application/vnd.github.raw+json');
    expect(init.headers.Authorization).toBe('Bearer ghs_token');

    respond(404);
    await expect(
      client.getFileContent('o', 'r', 'gone.ts', 'abc123', 'ghs_token'),
    ).resolves.toBeNull();
  });
  it('createPullRequestReview: one COMMENT review on the RIGHT side, pinned to the commit (Day 18)', async () => {
    respond(200, { id: 4242 });
    await expect(
      client.createPullRequestReview(
        'o',
        'r',
        7,
        {
          commitId: 'abc',
          body: 'Summary',
          comments: [{ path: 'a.ts', line: 3, body: 'Bug.' }],
        },
        'ghs_token',
      ),
    ).resolves.toBe(4242n);

    const [url, init] = fetchMock.mock.lastCall as [
      string,
      { method: string; body: string; headers: Record<string, string> },
    ];
    expect(url).toBe('https://api.github.com/repos/o/r/pulls/7/reviews');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({
      commit_id: 'abc',
      event: 'COMMENT',
      body: 'Summary',
      comments: [{ path: 'a.ts', line: 3, side: 'RIGHT', body: 'Bug.' }],
    });
  });

  it("createPullRequestReview: a refusal carries GitHub's reason and status; a 5xx does not", async () => {
    respond(422, {
      message: 'Unprocessable Entity',
      errors: ['Line could not be resolved'],
    });
    const refused = (await client
      .createPullRequestReview(
        'o',
        'r',
        7,
        { commitId: 'abc', body: '', comments: [] },
        'ghs_token',
      )
      .catch((e: unknown) => e)) as GithubRefusedError;
    expect(refused).toBeInstanceOf(GithubRefusedError);
    expect(refused.status).toBe(422);
    expect(refused.message).toBe(
      'Unprocessable Entity; Line could not be resolved',
    );

    respond(502);
    await expect(
      client.createPullRequestReview(
        'o',
        'r',
        7,
        { commitId: 'abc', body: '', comments: [] },
        'ghs_token',
      ),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('listPullRequestReviews: all pages, ids as BigInt, empty bodies as ""', async () => {
    respond(
      200,
      Array.from({ length: 100 }, (_, i) => ({
        id: i,
        body: 'x',
        commit_id: 'c',
      })),
    );
    respond(200, [{ id: 9007199254, body: null, commit_id: null }]);
    const reviews = await client.listPullRequestReviews(
      'o',
      'r',
      7,
      'ghs_token',
    );
    expect(reviews).toHaveLength(101);
    expect(reviews[100]).toEqual({ id: 9007199254n, body: '', commitId: null });
  });
});
