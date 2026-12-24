# Deployment and operations

Proposed URL hellopay.hellodeploy.online, existing HelloDeploy/PM2/Cloudflare Tunnel infrastructure subject to audit. Verify DNS ownership, TLS, port allocation, machine capacity, supported Node LTS, Redis persistence and MongoDB transactions, R2 private bucket, backup and restore. Do not make deployment/DNS changes in audit.

Processes: web/API, OCR worker (bounded memory/CPU), notification worker, scheduled reconciliation/usage health jobs. Separate staging/live envs, default sandbox and mock email. Proposed configuration names (no values): NODE_ENV, PORT, APP_BASE_URL, MONGODB_URI, REDIS_URL, SESSION_SECRET, R2_ENDPOINT, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, RESEND_API_KEY, RESEND_FROM, RESEND_DAILY_CAP=100, RESEND_MONTHLY_CAP=3000, PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PAYMENT_LIVE_ENABLED=false. Provider/bank limits in versioned admin settings, not hardcoded. Secret store and rotation; never commit .env. Webhook secrets per project, encrypted.

CI: lint/unit/integration/contract/security checks, dependency audit, reproducible build, migration dry run, backup, staged smoke test, owner approval then release. Rollback disables new checkout, preserves existing proof/status/outbox and financial history; no destructive DB rollback. Health endpoints minimal, readiness checks DB/queue, alerts for stale reconciliation, quota, backlog, failed webhook, CPU/memory/disk. Encrypted backups and restore rehearsal; reconcile actual bank records before reopening after restore. Daily ops and monthly close documented. Costs subject to free-tier capacity, provider fees and hardware/internet/power. No guarantee of free operation.

## Private staging (prepared, not deployed)

Staging shows sample QR codes and uses the pretend email sender. Startup still refuses live payments and real email. It lets the Hello projects connect over HTTPS before HP-13.

### Why not a normal HelloDeploy project
Read in the HelloDeploy code on 24 December 2026:
- It removes a project's own Dockerfile and starts one container from one command. HelloPay needs three processes.
- It mounts no lasting storage. Every new release would lose the proof images.
- Its Nginx template tells the app that visitors use plain HTTP (`X-Forwarded-Proto $scheme`), so the secure sign-in cookie would not be set.
- Its 10 MB upload limit is for the whole request, so a 10 MB receipt would be refused.

So HelloPay runs beside HelloDeploy on the same kind of server, with its own Compose file. HelloDeploy was not changed.

### What runs
| Service | Memory limit | Internet | Notes |
|---|---|---|---|
| web | 512 MB | yes | Listens on 127.0.0.1:4110 only |
| worker | 768 MB | no | Peak 471 MB on 40-megapixel photos, about 9 s each with 1.5 processors |
| notifier | 384 MB | yes | Sends project updates |
| mongo | 1 GB | no | Password, own replica set, separate users for app and backup |
| redis | 128 MB | no | Request counters only, nothing to back up |
| backup | 256 MB | no | Daily at 02:00 Manila time |

Limits add up to about 3 GB. Idle use was about 0.3 GB. App containers run without root rights and cannot change their own files.

### First start on the server
Needs Docker with Compose, Git, OpenSSL and about 5 GB of disk. Use the server account with user number 1000 if possible, because the backup files belong to it.

1. Clone the private repository and enter its folder.
2. `bash scripts/staging.sh init https://<staging-address>` writes `.env.staging` with random secrets.
3. Copy `STAGING_ENCRYPTION_KEY` and `STAGING_BACKUP_PASSPHRASE` to a password manager. Without them, backups and proof images cannot be opened.
4. `bash scripts/staging.sh build`, then `bash scripts/staging.sh up`.
5. Point the Cloudflare Tunnel hostname at `http://127.0.0.1:4110`. This changes DNS, so it needs its own approval. If Nginx stands between them, set `STAGING_PROXY_HOPS=2`, pass on Cloudflare's `X-Forwarded-Proto`, and allow 12 MB requests.
6. `bash scripts/staging.sh admin-create <email> "<name>" super_admin`, then `admin-grant` for `finance_admin` and `payment_admin`.
7. Let an outside service watch `https://<staging-address>/readyz`.

### Update and roll back
- Update: `git pull`, then `build`, then `up`. `up` makes a backup first.
- Roll back: `bash scripts/staging.sh up <older-tag>`. `docker images hellopay` lists the tags. Data stays, so read the rollback notes in IMPLEMENTATION_PLAN.md first.

### Backups
The backup container writes an encrypted copy of the database and proof images to `STAGING_BACKUP_DIR` every day, reads it back, and catches up after downtime. It removes copies older than 30 days but keeps at least the seven newest. System health warns when the last one is over 26 hours old.

**These copies are on the same machine.** Copy the folder to another machine or a cloud drive every day. That is not set up, because no destination was chosen. The files are encrypted.

`bash scripts/staging.sh restore-test` restores the newest backup into a temporary database, checks the financial records and proof images, and removes it. Run it every month. For a real restore, use `staging.sh restore` and then the steps in OPERATIONS.md.

### Test it
`npm run staging:smoke` starts the whole stack under another name on port 4191, sends a synthetic payment, tests backup, restore and rollback, and removes everything. It takes about 90 seconds.

### Not tested
A real server, a Cloudflare Tunnel, a public address, an ARM processor, and updates between two different versions.
