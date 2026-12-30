# Notes: how we deployed the AI PR Reviewer, and every test we ran

A step-by-step record of what was done on 2026-12-29 and 2026-12-30: what each step was,
why it was needed, the exact commands, and what came out. Read it top to bottom once;
afterwards use the last two sections (daily commands, troubleshooting) as a reference.

Contents
1. [The goal in one paragraph](#1-the-goal-in-one-paragraph)
2. [Part A: Preparing the app for a server](#part-a-preparing-the-app-for-a-server)
3. [Part B: Rehearsing on the Mac (local tests)](#part-b-rehearsing-on-the-mac-local-tests)
4. [Part C: Creating the Azure VM](#part-c-creating-the-azure-vm)
5. [Part D: Setting up the VM](#part-d-setting-up-the-vm)
6. [Part E: Live tests on the real server](#part-e-live-tests-on-the-real-server)
7. [Part F: Connecting GitHub and the end-to-end test](#part-f-connecting-github-and-the-end-to-end-test)
8. [Part G: The evaluation tests (how good are the reviews?)](#part-g-the-evaluation-tests-how-good-are-the-reviews)
9. [Part H: The code-quality checks (CI)](#part-h-the-code-quality-checks-ci)
10. [Daily commands](#daily-commands)
11. [Troubleshooting: problems we actually hit](#troubleshooting-problems-we-actually-hit)

---

> **Status:** after the end-to-end test, the Azure resource group was deleted on 2026-12-30 (no more charges) and the GitHub App's webhook URL was pointed back to smee.io. To run it again, follow [deploy-azure.md](deploy-azure.md); the steps below still apply.

## 1. The goal in one paragraph

Before, the app only ran on the Mac: `npm run start:dev` for the API, and
`npm run webhooks:relay` so that **smee.io** could pass GitHub's events to the laptop
(GitHub can't reach a laptop directly). If the laptop was closed, nothing worked.
**Deploying** means running the same app on a computer on the internet (an Azure
"virtual machine"), with a public HTTPS address that GitHub sends its events to directly.

```
Before:  GitHub ──▶ smee.io ──▶ your Mac (must be on)
After:   GitHub ──HTTPS──▶ Azure VM (Caddy ──▶ api ──▶ postgres, redis) ──▶ DeepSeek ──▶ review on GitHub
```

---

## Part A: Preparing the app for a server

Five new files, each solving one problem.

| File | Problem it solves |
|---|---|
| [`apps/api/Dockerfile`](../apps/api/Dockerfile) | The server has no Node, no dependencies, no compiled code. The Dockerfile packages all of that into an **image** |
| [`.dockerignore`](../.dockerignore) | Don't copy junk (`node_modules`, `dist`) or **secrets** (`.env`, `*.pem`) into the image |
| [`deploy/docker-compose.yml`](../deploy/docker-compose.yml) | Start 5 programs in the right order with the right settings |
| [`deploy/Caddyfile`](../deploy/Caddyfile) | HTTPS, and only let GitHub's webhook route through |
| [`deploy/.env.example`](../deploy/.env.example) | A template listing the secrets the server needs (the real file never goes in git) |

### A.1 The Dockerfile: three stages

An **image** is a packaged box: Linux + Node + our dependencies + our compiled code.
A **container** is a running copy of that box. Same box on the Mac and on Azure, so it
behaves the same everywhere.

| Stage | What it does | Why |
|---|---|---|
| `build` | Installs all dependencies, generates the Prisma client, compiles TypeScript to `dist/` | The "workshop" where everything is made |
| `migrate` | Same as `build`, with one command: `npx prisma migrate deploy` | Creates or updates the database tables. Needs the Prisma CLI, which is a dev dependency, so it uses the build stage |
| `runtime` | A fresh box with production dependencies only, plus `dist/` and the Prisma client copied in; runs as the user `node`, not root | Smaller (365 MB instead of 772 MB) and safer: fewer tools inside, and no root |

Choices worth remembering:
- **`node:24-slim` (Debian), not Alpine.** The embedding model's engine (onnxruntime) ships
  binaries that only work on Debian-style Linux.
- **`npm ci --ignore-scripts`.** See Troubleshooting #1.
- **The model cache folder is made writable by `node`.** See Troubleshooting #2.

### A.2 The compose file: five containers

| Container | What it is | Public? | Notes |
|---|---|---|---|
| `postgres` | the database (with pgvector) | No | Password from `deploy/.env`, not the old `codereviewer` default |
| `redis` | the job queue | No | `--appendonly yes` (queued jobs survive a restart), `noeviction` (never silently drop a job) |
| `migrate` | creates the tables, then exits | No | Waits until postgres is healthy |
| `api` | our app + the BullMQ workers | No | Waits until `migrate` **succeeded** and redis is healthy |
| `caddy` | the front door | **Yes, ports 80 and 443** | Gets the HTTPS certificate, forwards requests to the api |

Key ideas:
- **Start order** comes from `healthcheck` + `depends_on`: postgres ready → migrate runs →
  api starts. Otherwise the api could start before the tables exist.
- **Volumes** are folders that survive when a container is replaced: `pgdata` (database),
  `redisdata` (queue), `models` (the downloaded embedding model), `caddydata` (the certificate).
- **Containers reach each other by name** on a private network: `DATABASE_URL` says
  `@postgres:5432`, not `localhost`.
- **`restart: unless-stopped`**: after a crash or a reboot, Docker starts them again.

### A.3 The Caddyfile

Caddy is a **reverse proxy**: every request from the internet hits Caddy first, and Caddy
decides what to pass to the api.
- Give it a domain name and it gets a free **Let's Encrypt** certificate and renews it itself.
  (Port 80 must be open: Let's Encrypt checks ownership of the name through it.)
- It forwards only **`/webhooks/github`** and **`/`**. Everything else gets 404.
- **Why block `/ingestion`?** It has no login. Public, it would let anyone make the server
  clone and embed any repository, wasting CPU and disk. On the server, repos only come in
  through the GitHub App's signed installation events.

### A.4 A bug found while preparing

`apps/api/package.json` had `"start:prod": "node dist/main"`, but the build writes
`dist/src/main.js`. It had never been used, so nobody noticed. Fixed to `node dist/src/main`.

---

## Part B: Rehearsing on the Mac (local tests)

Before spending any Azure time, the **exact production setup** was run on the Mac. Your dev
Postgres and Redis (`codereviewer-postgres-1`, `codereviewer-redis-1`) kept running and were
never touched: the production stack has a different project name (`code-reviewer`) and no
published database ports.

### B.1 Build the images
```bash
docker build -f apps/api/Dockerfile --target runtime -t cr-api:test .
docker build -f apps/api/Dockerfile --target migrate -t cr-migrate:test .
```
- **First attempt: failed** at `npm ci` (Troubleshooting #1). Fixed with `--ignore-scripts`.
- **Second attempt: passed.** Runtime image 365 MB, migrate image 772 MB.

### B.2 A temporary secrets file
`deploy/.env` was built from `apps/api/.env` (only the needed keys), plus `DOMAIN=localhost`
and a random Postgres password. Only the key **names** were printed, never the values:
```
GROQ_API_KEY GITHUB_APP_ID GITHUB_PRIVATE_KEY GITHUB_WEBHOOK_SECRET DEEPSEEK_API_KEY DOMAIN POSTGRES_PASSWORD
```
`git check-ignore deploy/.env` confirmed git ignores it.

### B.3 Start the whole stack
```bash
docker compose -f deploy/docker-compose.yml up -d --build
```

### B.4 The checks, and what each one proved

| # | Test | Command | Expected | Got | What it proves |
|---|---|---|---|---|---|
| 1 | Migrations | `docker compose … logs migrate` | "All migrations have been successfully applied" | ✅ | The `migrate` stage works and the tables exist |
| 2 | App starts | `docker compose … logs api` | "Nest application successfully started" | ✅ | Config, Prisma, Redis all connect inside containers |
| 3 | HTTPS through Caddy | `curl -sk https://localhost/` | `Hello World!` | ✅ | Caddy → api works (locally Caddy uses its own certificate, hence `-k`) |
| 4 | `/ingestion` blocked | `curl -sk -X POST https://localhost/ingestion` | 404 | ✅ 404 | Nobody outside can trigger indexing |
| 5 | Fake webhook rejected | `curl -sk -X POST https://localhost/webhooks/github -d '{}'` | 401 | ✅ 401 | Signature checking works in production mode |
| 6 | The full indexing pipeline, inside the container | a `fetch` to `localhost:3001/ingestion` run *inside* the api container, for `sindresorhus/escape-string-regexp` | repo cloned, chunked, embedded | ✅ 13 files → 13 chunks → 13 embedded, in 8 s | The riskiest parts work on Linux: cloning, tree-sitter `.wasm`, the model download and onnxruntime |

Test 6 was the important one. Tests 1–5 could pass while the model or tree-sitter still
failed on Linux; test 6 exercises them for real.

### B.5 Clean up
```bash
docker compose -f deploy/docker-compose.yml down -v   # stop and delete the test containers AND volumes
rm deploy/.env                                         # delete the local copy of the secrets
docker rmi cr-api:test cr-migrate:test
```
Then the files were committed and pushed (commit `1df3632`), because the VM gets the code
with `git clone`.

---

## Part C: Creating the Azure VM

### C.1 The SSH key (made on the Mac)
```bash
ssh-keygen -t ed25519 -f ~/.ssh/azure_code_reviewer
```
This makes two files in the hidden folder `/Users/dmdgoldprosperity/.ssh/`:

| File | What | Rule |
|---|---|---|
| `azure_code_reviewer` | **private key** (the key) | Never share, never commit, never paste anywhere |
| `azure_code_reviewer.pub` | **public key** (the lock) | Safe to share; pasted into the Azure form |

How login works: the VM sends a random challenge, the Mac signs it with the private key,
the VM checks the signature with the public key. The private key never leaves the Mac.

### C.2 The form (Portal → Virtual machines → Create)

| Setting | Chosen | Why |
|---|---|---|
| Preset screen | **Skip this step** | "Production" adds paid high availability and backup |
| Resource group | `code-reviewer-rg` | A folder for everything; deleting it deletes it all |
| VM name | `code-reviewer-vm` | |
| Region | South India | Close to you |
| Availability | No infrastructure redundancy | No extra cost |
| Security type | Trusted launch | Free, fine |
| Image | Ubuntu Server 24.04 LTS, x64 Gen2 | Common server Linux, updates until 2029 |
| Size | **Standard_D2s_v5** (2 vCPU, 8 GB, $0.135/hour) | B-series (cheaper) wasn't offered to the free trial in South or Central India |
| Spot discount | Off | Spot VMs can be shut down by Azure at any moment |
| Authentication | SSH public key, user `azureuser`, "Use existing public key" | No password to guess |
| Inbound ports | 22, 80, 443 | SSH; Let's Encrypt's check; HTTPS for GitHub |
| Disk | Standard SSD | Cheaper than Premium, fast enough |
| Auto-shutdown | On, 23:00 India Standard Time, with notification | Safety net if you forget to stop it |
| Backup, alerts | Off | Paid extras not needed for learning |

Review page price: **0.1350 USD/hr, "Subscription credits apply"**.

Bumps on the way: the form reset once (resource group and VM name went empty, so they were
filled in again).

### C.3 The address
VM → Public IP → Configuration → **DNS name label** `viren-code-reviewer` →
`viren-code-reviewer.southindia.cloudapp.azure.com` (IP `52.172.92.94`).
A name is needed because HTTPS certificates are issued for names, not IP addresses.

### C.4 First check (from the Mac, read-only)
```bash
dig +short viren-code-reviewer.southindia.cloudapp.azure.com      # → 52.172.92.94
ssh -i ~/.ssh/azure_code_reviewer azureuser@viren-code-reviewer.southindia.cloudapp.azure.com \
  'hostname; lsb_release -ds; nproc; free -h; df -h /; which docker'
```
Result: `code-reviewer-vm`, Ubuntu 24.04.5 LTS, 2 CPUs, 7.7 GB RAM, 27 GB free disk,
Docker not installed yet. So the name resolves and the key works.

---

## Part D: Setting up the VM

All of these run **on the VM**. Log in first:
```bash
ssh -i ~/.ssh/azure_code_reviewer azureuser@viren-code-reviewer.southindia.cloudapp.azure.com
```
The prompt changes to `azureuser@code-reviewer-vm:~$`: from then on, commands run in Chennai,
not on the Mac. Always check the prompt before typing.

`azureuser` was created **by Azure** when the VM was made, from the "Username" field, with
your public key stored for it and permission to use `sudo` (run a command as admin).

### D.1 Install Docker
```bash
curl -fsSL https://get.docker.com | sudo sh       # Docker's official install script
sudo usermod -aG docker azureuser                 # optional, see below
```
Result: Docker Engine 29.10.2 and the Compose plugin installed, Docker started at boot.

**About the second line:** Docker keeps a list of users allowed to use it (the `docker`
group). That line adds `azureuser` to the list, so `docker …` works without `sudo`. It only
takes effect after logging out and back in. Skipping it is fine: just put `sudo` before
every docker command, which is what we did.

### D.2 Get the code
```bash
git clone https://github.com/Viren0990/code-reviewer.git
```
The repo is public, so no login is needed. Result: 443 objects received.

### D.3 Send the secrets (on the **Mac**, in a second terminal tab)
```bash
cd "/Users/dmdgoldprosperity/Documents/Demo/Code Reviewer"
grep -E '^(DEEPSEEK_API_KEY|GROQ_API_KEY|GITHUB_APP_ID|GITHUB_PRIVATE_KEY|GITHUB_WEBHOOK_SECRET)=' apps/api/.env > deploy/.env
echo "LLM_PROVIDER=deepseek" >> deploy/.env
echo "DOMAIN=viren-code-reviewer.southindia.cloudapp.azure.com" >> deploy/.env
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" >> deploy/.env
cut -d= -f1 deploy/.env                     # check: names only, 8 of them
scp -i ~/.ssh/azure_code_reviewer deploy/.env azureuser@viren-code-reviewer.southindia.cloudapp.azure.com:code-reviewer/deploy/.env
rm deploy/.env                              # delete the local copy
```
Why this way: secrets **never** go through git (anything pushed to GitHub stays public
forever). `scp` copies the file through the same encrypted connection as SSH.

### D.4 Start everything (back **on the VM**)
```bash
cd code-reviewer
ls -la deploy/                                                # .env should be listed
sudo docker compose -f deploy/docker-compose.yml up -d --build  # 3–5 minutes the first time
sudo docker compose -f deploy/docker-compose.yml ps
```
Result:
```
NAME                       IMAGE                    STATUS                    PORTS
code-reviewer-api-1        code-reviewer-api        Up                        3001/tcp
code-reviewer-caddy-1      caddy:2                  Up                        0.0.0.0:80->80/tcp, 0.0.0.0:443->443/tcp
code-reviewer-postgres-1   pgvector/pgvector:pg16   Up (healthy)              5432/tcp
code-reviewer-redis-1      redis:7-alpine           Up (healthy)              6379/tcp
```
`migrate` isn't listed because it ran once, created the tables, and exited. That's correct.
Only Caddy shows `0.0.0.0:…->…`, meaning only Caddy is reachable from outside.

---

## Part E: Live tests on the real server

### E.1 From the Mac, against the public address

| Test | Command | Got | Meaning |
|---|---|---|---|
| Home page over HTTPS | `curl https://viren-code-reviewer.southindia.cloudapp.azure.com/` | `Hello World!` | Internet → Caddy → api works |
| Real certificate | `openssl s_client … \| openssl x509 -noout -issuer -enddate` | issuer **Let's Encrypt**, valid until **30 Mar 2027** | Caddy got a trusted certificate by itself; it renews automatically |
| `/ingestion` blocked | `curl -X POST …/ingestion` | **404** | Not reachable from outside |
| Fake webhook | `curl -X POST …/webhooks/github -d '{}'` | **401** | Unsigned events are rejected (this one shows in the logs as "Rejected webhook with an invalid signature") |

### E.2 SSH security check
```bash
ssh … 'sudo sshd -T | grep -iE "^(passwordauthentication|permitrootlogin|pubkeyauthentication|kbdinteractiveauthentication) "'
```
| Setting | Value | Meaning |
|---|---|---|
| `passwordauthentication` | no | Passwords are not accepted at all |
| `kbdinteractiveauthentication` | no | No other typed-code login |
| `pubkeyauthentication` | yes | A key is the only way in |
| `permitrootlogin` | without-password | Root could only use a key, and has none, so root can't log in |

The SSH log also showed **2 failed login attempts by strangers** within the first hour. That's
normal for any public server: bots scan the whole internet. Without the private key they get
`Permission denied (publickey)`.

**The rule:** anyone can know the address and the username; only the computer holding
`~/.ssh/azure_code_reviewer` can log in. Protect that file.

---

## Part F: Connecting GitHub and the end-to-end test

### F.1 Point the App at the server
GitHub → Settings → Developer settings → GitHub Apps → the App → Edit → **Webhook URL**:
```
https://viren-code-reviewer.southindia.cloudapp.azure.com/webhooks/github
```
The webhook secret stays the same (the server has it in `deploy/.env`). Keep the old smee
URL somewhere: you need it to develop locally again.

### F.2 Fill the empty database
The new database didn't know the App was installed. App → **Advanced → Recent Deliveries**
→ the `installation` (`created`) delivery → **Redeliver**.

Watched on the VM with:
```bash
sudo docker compose -f deploy/docker-compose.yml logs -f api      # Ctrl+C stops watching, not the app
```

| Time (UTC) | Log line | Meaning |
|---|---|---|
| 4:43:04 | `Nest application successfully started` | App booted |
| 4:43:22 | `Rejected webhook with an invalid signature` | The fake webhook from test E.1 |
| 4:51:02 | `Queued delivery …: installation.created` | The redelivery arrived straight from GitHub; **the signature matched**, so the webhook secret is right |
| 4:51:03 | `New token for installation 198380121` | The server logged in as the App; **the private key works** |
| 4:51:03 | `Synced installation … 2 repos, 2 added` | It asked GitHub which repos the App is on and saved them |
| 4:51:03 | `Queued ingestion job` ×2 | One indexing job per repo, into the Redis queue |
| 4:51:10–11 | `17 added` / `25 added`, `Chunked … into 86 / 110 chunks` | Cloned and split into functions; **the same numbers as on the Mac** (86 and 110) |
| 4:51:27 | `Embedded 86 chunks …` | The model downloaded and turned the code into vectors |

Why replaying an old event is safe: the sync asks GitHub for the **current** state instead
of trusting the event's contents (decision 010).

### F.3 The end-to-end test
A pull request with a planted bug was opened on a test repo, with **nothing running on the
Mac** (no `start:dev`, no relay). The bot (`viren-code-reviewer[bot]`) posted its review on
the PR. That's the whole chain in the cloud:

```
PR opened → GitHub webhook → Caddy (HTTPS) → api checks signature → queue → diff + retrieval
→ DeepSeek → validation → review posted on GitHub
```

---

## Part G: The evaluation tests (how good are the reviews?)

Run on 2026-12-29, on the Mac, before deploying. Code in [`apps/api/scripts/eval/`](../apps/api/scripts/eval/);
full write-up in [decision 019](decisions/019-evaluation.md) and study guide §22.1–22.6.

### G.1 What it is
A fixed set of **30 cases** in two real repos we index (ky and got):
- **22 planted bugs**, each a small find-and-replace on a real file (`>=` becomes `>`, an
  `await` removed, `destroy(error)` loses its argument, a `Math.min` cap removed…), each with a
  category and a pattern its comment must match (`mustMention`) to count as the right reason;
- **8 harmless changes** (refactors that keep behaviour), where a good reviewer says nothing.

Each case runs through the **real pipeline**: retrieval → prompt → DeepSeek → validation. What
is scored is what would actually be **posted**.

### G.2 How a case is judged
| Verdict | Meaning |
|---|---|
| caught | a posted comment within 2 lines of the change that matches `mustMention` |
| wrong-reason | a comment on the right line, about something else |
| suggestion | noticed only as a suggestion, which isn't posted |
| missed | nothing posted near the change |
| quiet / false-positive | for harmless cases: nothing posted / something posted |

### G.3 The commands
```bash
cd apps/api
npm run eval -- --check                   # do all 30 cases still apply to the indexed code? (no model calls)
npm run eval                              # one run, with retrieval context
npm run eval -- --no-context              # one run, diff only (what does retrieval add?)
npm run eval -- --runs 3 --quiet          # three runs each, to see what's stable
npm run eval -- --runs 3 --no-context --quiet
```

### G.4 Results (DeepSeek Flash, 3 runs each)

| | With retrieval (normal) | Diff only |
|---|---|---|
| **Recall** (bugs caught for the right reason) | **67%** (44/66) | 71% (47/66) |
| **False positives** (complaints on fine code) | **0%** (0/24) | 13% (3/24) |
| **Precision** (posted comments about the bug) | 94% | 94% |
| Needs-context bugs | 0/6 | 0/6 |
| Same verdict on all 3 runs | 29/30 | 28/30 |
| Input tokens per case | ~3,000 | ~770 |
| Time per case | 0.9 s | 0.8 s |

By category (with retrieval): logic 26/33, resource 6/6, null-handling 3/3, injection 3/3,
security 6/9, async 0/3, error-handling 0/3, breaking-change 0/6.

The two baseline result files are committed in [`apps/api/eval-results/`](../apps/api/eval-results/);
other runs are ignored by git.

### G.5 The investigations (checking before concluding)
1. **The 8 fast misses (0.4 s each)** looked suspicious, like a crash. The saved results showed
   5 output tokens each: the model answered with an empty list. Real misses, not errors.
2. **The one false positive** (diff only): `in` instead of `Object.hasOwn` in got. It's safe
   only because `parameters` is created with `Object.create(null)`, a line **outside the
   diff**. Without context the model flagged it 3/3; with context, never. Retrieval's real win.
3. **The breaking-change misses** looked like retrieval not finding the caller. The eval was
   changed to record what each prompt contained: the only real caller,
   `Ky.#retryFromError` (`await delay(remainingTimeout, delayOptions)`), **was in the prompt**.
   The model didn't connect the two. A model or prompt weakness, not retrieval (study guide bug 24.44).
4. **The decompress case** (`destroy(error)` → `destroy()`): caught 3/3 diff-only, 0/3 with
   context, whose chunks included the decompression-error tests. Possibly "it's tested, so
   it's fine". One case, so a lead, not a conclusion.

### G.6 What it means
- Retrieval buys **precision, not recall**: it stops confident wrong comments.
- Weak spots to work on: breaking changes and async.
- 30 cases is small (one case = 4.5 points of recall), and ky and got are popular, so the
  model may have seen them in training. Treat 67% as an upper bound for unfamiliar code.
- Any future prompt, weight or model change: rerun `npm run eval -- --runs 3` and compare
  with the baselines.

---

## Part H: The code-quality checks (CI)

Every push to GitHub runs [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) (GitHub Actions):

| Job | Steps |
|---|---|
| api | `npm ci` → `prisma generate` → `typecheck` → `lint:check` → `test` (269 tests, 26 suites) → `build` |
| web | `npm ci` → `lint` → `build` |

Run locally before committing (in `apps/api`): `npm run lint:check`, `npm run typecheck`, `npm test`.
Every push in these two days passed CI, including the evaluation commit, the history rewrite
and the deployment commit.

---

## Daily commands

**SSH into the server** (from the Mac):
```bash
ssh -i ~/.ssh/azure_code_reviewer azureuser@viren-code-reviewer.southindia.cloudapp.azure.com
```

**On the VM**, in `~/code-reviewer`:
| Task | Command |
|---|---|
| See the containers | `sudo docker compose -f deploy/docker-compose.yml ps` |
| Watch the app's logs | `sudo docker compose -f deploy/docker-compose.yml logs -f api` (Ctrl+C to stop watching) |
| Last 100 log lines | `sudo docker compose -f deploy/docker-compose.yml logs --tail 100 api` |
| Deploy new code after a push | `git pull && sudo docker compose -f deploy/docker-compose.yml up -d --build` |
| Restart just the app | `sudo docker compose -f deploy/docker-compose.yml restart api` |
| Stop everything (keep data) | `sudo docker compose -f deploy/docker-compose.yml down` |
| Look inside the database | `sudo docker compose -f deploy/docker-compose.yml exec postgres psql -U codereviewer` |

**In the Azure portal:**
| Task | Where |
|---|---|
| Stop billing for the VM | `code-reviewer-vm` → **Stop** (auto-shutdown also does this at 23:00) |
| Start it again | → **Start** (containers come back by themselves; the address stays the same) |
| Remove everything for good | Resource groups → `code-reviewer-rg` → **Delete resource group** |

**Switching between local and server:** only one place receives webhooks at a time. To
develop on the Mac, set the App's Webhook URL back to the smee URL; to use the server, set it
to `https://viren-code-reviewer.southindia.cloudapp.azure.com/webhooks/github`.

**Costs:** running $0.135/hour; stopped, only the disk (~$2/month) and IP (~$3/month); deleted,
$0. The $200 credit lasts 30 days from sign-up.

---

## Troubleshooting: problems we actually hit

| # | Problem | Cause | Fix |
|---|---|---|---|
| 1 | `docker build` failed at `npm ci` with `gyp ERR! find Python` | The tree-sitter grammar packages try to compile C code at install, which needs Python and a compiler | `npm ci --ignore-scripts`: we only use their prebuilt `.wasm` files |
| 2 | (Caught before it failed) the model would fail to download in the container | transformers.js saves the model inside its own package folder, owned by root, but the app runs as `node` | The Dockerfile creates that folder and gives it to `node`; a volume keeps the model |
| 3 | `start:prod` pointed to a file that doesn't exist | The build writes `dist/src/main.js`, not `dist/main.js` | Fixed in `package.json` |
| 4 | Azure's preset screen picked a "Production" setup | Defaults add high availability and backup (paid) | "Skip this step" |
| 5 | No B-series sizes ("Size not available") | Not offered to the free trial in South or Central India | Used Standard_D2s_v5 with auto-shutdown |
| 6 | The VM form went blank at the top | The portal reset the resource group and VM name | Filled them in again before Create |
| 7 | `docker` says "permission denied" without `sudo` | `azureuser` isn't in the docker group in the current login | Use `sudo docker …`, or log out and back in after `usermod` |
| 8 | The server's database didn't know the App was installed | `installation.created` had been sent to the laptop days earlier | Redeliver it from the App's Advanced tab (or untick and re-tick a repo under Install App → Configure) |
