# 007: Authenticating as a GitHub App

## Context

The reviewer must read repos, receive webhooks and post reviews. Until Day 7 it called
GitHub's public API anonymously (60 requests/hour, public repos only, no way to comment).
It needs an identity of its own.

## Decision

**A GitHub App**, `viren-code-reviewer` (App ID 6324662), with the least permissions the
reviewer needs (as confirmed by `GET /app`):

| Permission | Level | For |
|---|---|---|
| Contents | read | cloning and reading files |
| Pull requests | write | reading diffs, posting reviews |
| Metadata | read | required by GitHub |

Events: `pull_request`, `push` (installation events are always sent). During development,
webhooks should point at a relay such as smee.io, since GitHub can't reach `localhost` (Day 8).

**App JWTs signed by hand** with `node:crypto` (`app-jwt.ts`): RS256, `iss` = App ID,
`iat` = now − 60 s (clock skew), `exp` = now + 9 min (GitHub's cap is 10). A fresh JWT per
use, never cached: signing costs ~1 ms. `createAppJwt` is pure, with the time passed in.

**Configuration fails fast.** `GITHUB_APP_ID` (numeric), `GITHUB_PRIVATE_KEY` and
`GITHUB_WEBHOOK_SECRET` (≥ 32 characters) are required. `validate()` parses the key at
startup, so a malformed key stops the server with a message explaining the `\n` format.
The key is stored in `.env` on one line with `\n` escapes, and `parsePrivateKey` expands
them itself, because not every env loader does (dotenv does inside double quotes; Docker's
`--env-file` doesn't).

**`GithubAppAuth`** (Nest service) parses the key once in its constructor and exposes
`createAppJwt()` and `getApp()`. `npm run github:whoami` checks the setup against GitHub.

## Alternatives considered

- **A personal access token:** comments would come from the owner's account, the token
  has the owner's full reach, and it breaks when the owner leaves.
- **An OAuth app:** still acts as a user; no per-repo installation model.
- **`@octokit/auth-app` (or `jsonwebtoken`, `jose`):** the usual production choice. It also
  handles installation tokens and their caching. Writing the JWT by hand is ~20 lines and
  makes the mechanism visible for learning. **Revisit on Day 9**, when installation-token
  caching and refresh make the library more valuable.
- **Store the key as a file path** (`GITHUB_PRIVATE_KEY_PATH`): avoids the one-line
  escaping problem, but a file is awkward in containers and secret managers, which deal in
  environment variables.
- **Base64-encode the whole PEM:** no escaping problem, but unreadable and easy to paste
  wrong silently. The parse-at-startup check gives the same safety.
- **A `GET /app` HTTP endpoint for the check:** it would expose the App's details to anyone
  calling the API. A script is enough.

## Consequences

- The API refuses to start without valid GitHub App credentials, in every environment,
  including a teammate's laptop: `.env.example` documents the format.
- `.pem` files are git-ignored. The downloaded key also sits in the project folder: better
  kept outside it (e.g. `~/.config/`), since `.env` already holds a copy.
- The App identity alone can't read repos; Day 9 exchanges the JWT for installation tokens.
- `GITHUB_API` and the standard headers moved to `github-api.ts`, shared by both clients.
