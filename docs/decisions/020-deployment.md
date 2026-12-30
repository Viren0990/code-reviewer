# 020: One VM with Docker Compose, Caddy for HTTPS, and a server we can stop

## Context

Until now the App only ran on a laptop: `start:dev` for the API, and smee.io relaying
GitHub's webhooks, because GitHub can't reach a laptop. For the project to be "live", the
API, its workers, Postgres (with pgvector) and Redis have to run somewhere reachable over
HTTPS, without the laptop.

Constraints: no budget and no usable credit card for most hosts (Oracle Cloud declined the
card). An Azure free account gave $200 of credit for 30 days. The goal is to learn
deployment and show it working, then stop the server, not to run it for months.

## Decision

**One Ubuntu VM running everything with Docker Compose** ([`deploy/docker-compose.yml`](../../deploy/docker-compose.yml)):

| Container | Role |
|---|---|
| `postgres` (pgvector/pgvector:pg16) | the database; no published port, only reachable by the other containers |
| `redis` | the queues; append-only file so queued jobs survive a restart, `noeviction` so BullMQ keys are never dropped |
| `migrate` | `prisma migrate deploy`, runs once and exits; the API waits for it to succeed |
| `api` | the NestJS app and its BullMQ workers |
| `caddy` | the only public container (80, 443): HTTPS and routing |

**A multi-stage Dockerfile** ([`apps/api/Dockerfile`](../../apps/api/Dockerfile)):
`build` (all dependencies, Prisma client, compile) → `migrate` (the build stage plus the
Prisma CLI) → `runtime` (production dependencies only, compiled code, runs as `node`).
Debian slim, not Alpine, because onnxruntime ships glibc binaries. `npm ci --ignore-scripts`,
because the tree-sitter grammars try to compile native bindings we never use (we load their
`.wasm`). Images: runtime 365 MB, migrate 772 MB.

**Caddy as the front door** ([`deploy/Caddyfile`](../../deploy/Caddyfile)). It gets and renews a
Let's Encrypt certificate for the VM's free Azure DNS name
(`<label>.<region>.cloudapp.azure.com`), so no domain had to be bought. It passes through only
`POST /webhooks/github` and `GET /`; everything else is 404. `POST /ingestion` has no
authentication, and exposed it would let anyone make the server clone and embed any repo.

**Secrets never go through git.** `deploy/.env` is made on the laptop from `apps/api/.env`
plus a newly generated Postgres password, copied with `scp` over SSH, and deleted locally.

**SSH by key only.** The VM accepts no passwords (`passwordauthentication no`); an ed25519
key made for this server is the only way in.

**Stop, don't keep.** Auto-shutdown at 23:00 IST, a budget alert, and stopping the VM after
use. Deleting the resource group removes everything.

## Alternatives considered

- **A platform (Railway, Render, Fly.io):** less to manage, but each needs a card, and
  pgvector, Redis and workers across several paid services cost more than one VM.
- **Managed Postgres and Redis on Azure:** the production answer (backups, patching), but
  several times the price of the VM, and the data here is re-creatable from GitHub.
- **Building images on the laptop and pushing them to a registry:** the laptop is ARM and
  the VM x64, and a registry is one more account. Building on the VM from `git clone` is
  simpler at this size.
- **Exposing the API directly on port 3001:** no HTTPS (GitHub warns and the secret's
  signature would travel over plain HTTP), and every route would be public.

## Consequences

- **Status:** the VM and its resource group were deleted on 2026-12-30 after the live test, to stop billing, and the App's webhook URL was set back to smee.io. Recreating it follows [deploy-azure.md](../deploy-azure.md).

- **Verified live on 2026-12-30.** `https://viren-code-reviewer.southindia.cloudapp.azure.com/`
  answers over HTTPS (Let's Encrypt). `POST /ingestion` → 404, an unsigned webhook → 401. The
  App's webhook URL was pointed at the VM and the original `installation.created` delivery
  was redelivered: the server synced the installation, indexed both test repos (86 and 110
  chunks, the same as locally) and embedded them. A pull request opened on GitHub was
  reviewed and commented on by the bot, with nothing running on the laptop.
- The VM size is Standard_D2s_v5 (2 vCPU, 8 GB, $0.135/hour). B-series sizes were not offered
  to the free-trial subscription in South or Central India.
- The database lives on the VM's disk only: no backups. Fine for a learning server whose
  data can be rebuilt from GitHub; production needs backups or a managed database.
- Deploys are manual (`git pull` and `docker compose up -d --build` on the VM). Automatic
  deploys from GitHub Actions are the next step if the server is kept.
- Only one place receives webhooks at a time. Developing locally again means setting the
  App's webhook URL back to the smee.io URL.
- Anyone can reach ports 22, 80 and 443. Bots tried SSH within the first hour; with key-only
  login they can't get in. Port 22 could be limited to one IP in the network security group.
