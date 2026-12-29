// Shared by every GitHub REST call.
export const GITHUB_API = 'https://api.github.com';

export const GITHUB_HEADERS = {
  Accept: 'application/vnd.github+json',
  // Pin the API version: GitHub can change response shapes between versions.
  'X-GitHub-Api-Version': '2022-11-28',
  // GitHub rejects requests without a User-Agent.
  'User-Agent': 'code-reviewer',
} as const;
