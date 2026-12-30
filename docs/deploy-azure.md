# Deploying to an Azure VM (and stopping it afterwards)

One Ubuntu VM runs everything with Docker Compose: Postgres (pgvector), Redis, a one-off
migration container, the API (which also runs the queue workers) and Caddy, which gets a
free HTTPS certificate and forwards GitHub's webhooks to the API.

```
GitHub ──HTTPS──▶ Caddy :443 ──▶ api :3001 ──▶ postgres, redis   (only Caddy is public)
```

Files: [`apps/api/Dockerfile`](../apps/api/Dockerfile), [`deploy/docker-compose.yml`](../deploy/docker-compose.yml),
[`deploy/Caddyfile`](../deploy/Caddyfile), [`deploy/.env.example`](../deploy/.env.example).

## 0. Before anything: a budget alert
Portal → **Cost Management + Billing → Budgets → Add**: amount $10, alert at 50% and 100%
to your email. The free credit ends after 30 days; the alert tells you if something keeps
billing.

## 1. Create the VM (portal → Virtual machines → Create)
| Setting | Value | Why |
|---|---|---|
| Resource group | new: `code-reviewer-rg` | Deleting the group later deletes everything at once |
| Name | `code-reviewer-vm` | |
| Region | **(Asia Pacific) Central India** | Closest to you |
| Image | **Ubuntu Server 24.04 LTS – x64 Gen2** | |
| Size | **Standard_B2s** (2 vCPU, 4 GB) if offered; otherwise the cheapest 2-vCPU size with ≥ 4 GB. We used **Standard_D2s_v5** (8 GB, $0.135/hour): B-series wasn’t offered to the free trial in South or Central India | Postgres + Redis + Node + the embedding model need ~2 GB |
| Authentication | **SSH public key**, username `azureuser`, source "Use existing public key" | Paste the `ssh-ed25519 …` line of `~/.ssh/azure_code_reviewer.pub` |
| Inbound ports | **SSH (22), HTTP (80), HTTPS (443)** | 80 is needed for the certificate challenge |
| Disk (Disks tab) | Standard SSD, 30 GB | |

Review + create. Then open the VM → **Public IP address → Configuration → DNS name label**:
e.g. `viren-code-reviewer` → your domain is `viren-code-reviewer.centralindia.cloudapp.azure.com`.

## 2. Install Docker on the VM
```bash
ssh -i ~/.ssh/azure_code_reviewer azureuser@<DOMAIN>
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker azureuser && exit        # optional: log in again to use docker without sudo
# (or skip it and put sudo before every docker command)
```

## 3. Put the code and the secrets on it
```bash
# on the VM
git clone https://github.com/Viren0990/code-reviewer.git && cd code-reviewer
```
Secrets never go through git. Make `deploy/.env` on your Mac from `apps/api/.env`, copy it,
and delete the local copy (see `deploy/.env.example` for the keys):
```bash
# on the Mac, repo root
scp -i ~/.ssh/azure_code_reviewer deploy/.env azureuser@<DOMAIN>:code-reviewer/deploy/.env && rm deploy/.env
```

## 4. Start it
```bash
# on the VM, in code-reviewer/
docker compose -f deploy/docker-compose.yml up -d --build     # first build: a few minutes
docker compose -f deploy/docker-compose.yml logs -f api       # Ctrl+C to stop following
curl https://<DOMAIN>/                                         # → Hello World!
```

## 5. Point the GitHub App at it
GitHub → Settings → Developer settings → GitHub Apps → your App → **Webhook URL** =
`https://<DOMAIN>/webhooks/github` → Save. (The secret stays the same.)

The new database knows nothing yet. Make GitHub send the installation again:
App → **Advanced → Recent Deliveries** → an `installation` delivery → **Redeliver**
(works for deliveries up to 3 days old). Otherwise: **Install App → Configure** on your
account, untick and re-tick a repository, Save. Either way the repos are synced and indexed.

Then open a pull request on a test repo: the review should appear within seconds.

## 6. Stop it (and start it again)
- **Stop:** portal → the VM → **Stop**. The VM is *deallocated*: compute billing stops.
  The disk (~$2/month) and the IP address still cost a little.
- **Start:** portal → **Start**. Docker starts at boot and every container has
  `restart: unless-stopped`, so the app comes back by itself; the DNS name stays the same.
- While it's stopped, set the App's Webhook URL back to your smee.io URL to develop locally
  (`npm run webhooks:relay` reads it from there).

## 7. Delete everything
Portal → Resource groups → `code-reviewer-rg` → **Delete resource group**. Nothing is left
to bill. The code and the database contents are not backed up anywhere else.

## Updating after a push
```bash
cd code-reviewer && git pull && docker compose -f deploy/docker-compose.yml up -d --build
```
Migrations run automatically (the `migrate` container) before the API starts.

## What's deliberately simple
- Postgres runs on the same VM, not a managed database: cheap, but the VM's disk is the
  only copy of the data. Fine for learning; production wants backups.
- `POST /ingestion` is not exposed by Caddy (anyone could make the server clone and embed
  any repo). Repos come in through the App's installation events only.
- No automatic deploys yet: `git pull` and `up --build` by hand.
