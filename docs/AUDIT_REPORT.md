# HP-00 audit report

Status: complete, 24 December 2026. The owner approved the resulting action plan for HP-01 to HP-03, local and sandbox only, on the same date.

Method: read-only inspection of this package and of sibling repositories under `MyProjects/`. No `.env` file was opened; only variable names in example files were read. No remote service, deployment or provider account was inspected.

## Inventory

| Item | Evidence | Result |
|---|---|---|
| Repository | This folder | No git repository or code existed. Baseline created on branch `main`. |
| HelloRun | `helloRun` at `e4e9b35`, branch `feat/year-in-motion-v1-1` | Express 4, CommonJS, MongoDB and PostgreSQL. Has payment proof, OCR, R2 and notification code. |
| HelloDeploy | `HelloDeploy` at `75cdd6c`, branch `main` | ES modules, MongoDB, Redis, BullMQ. Has reusable security modules. No MFA code found. |
| Local runtime | `node -v`, `nproc`, `free` | Node 20 by default, Node 22.23.1 through nvm; 8 CPUs, 14 GiB memory. |
| Local MongoDB | `helloRun/compose.dev.yml` | Single-node replica set pattern supports transactions. |

## Findings register

Evidence paths are relative to `MyProjects/`.

| ID | Severity | Evidence | Finding | Impact | Proposed action | Phase | Status |
|---|---|---|---|---|---|---|---|
| AUD-001 | Low | Package layout | Specs were two folders deep with byte-identical copies at root | Copies could drift | Keep one copy at root and in `docs/` | HP-00 | Fixed |
| AUD-002 | High | `helloRun/src/models/Event.js` (`paymentQrImageUrl`, `paymentAccountName`); `helloRun/src/views/pages/order-payment.ejs` | Event fees are paid to each organizer's own QR and reviewed by the organizer | Routing them through HelloPay would be third-party settlement, which is excluded | Pilot with HelloRun platform shop orders, where `event_id is null` | HP-11 | Owner to confirm |
| AUD-003 | High | `HelloDeploy/apps/web/src/services/quota.service.js`; `HelloDeploy/apps/worker/src/deployment/container.js` | One container per project, default 256 MB and 0.25 CPU, 64 MB `/tmp`, at most 3 restarts | Separate web, OCR and notification processes do not fit as is | Choose raised quotas, separate projects or host-managed PM2 | Before HP-12 | Open |
| AUD-004 | High | `new Resend(` in HelloRun, HelloTasks, HelloDeploy, HelloUniversity and hello_wellness_shop; `helloRun/src/services/email-budget.service.js` | Five apps contain Resend senders. HelloRun counts only its own sends, by UTC day, and critical mail bypasses its limit | HelloPay cannot assume the full 100 per day | Confirm account ownership, then use a dedicated account or a fixed share | Before HP-09 | Owner decision |
| AUD-005 | Medium | `docs/CHECKOUT_WORKFLOW.md` step 2; `docs/IMPLEMENTATION_PLAN.md` | Capacity must be reserved before a QR is revealed, but QR checkout (HP-03) precedes capacity (HP-04) | A real QR could be shown without a cap check | Show only a marked sample QR until HP-04 passes | HP-03, HP-04 | Fixed in HP-04 |
| AUD-006 | Medium | `docs/IMPLEMENTATION_PLAN.md` | HP-03 needs a proof path but private storage arrives in HP-05 | No storage for the demo | Local private-disk adapter now, R2 adapter later | HP-03, HP-05 | Encrypted local disk in HP-05; R2 needs a bucket |
| AUD-007 | Medium | Computed from `docs/DESIGN_SYSTEM.md` tokens | On ivory, expired is 4.36:1 and unavailable 4.43:1. On mist, pending is 4.41:1, expired 4.01:1 and unavailable 4.07:1. The focus color on the deep surface is 2.16:1 | Below WCAG 2.2 AA in those pairs | Adjust the pairs, not the brand color | HP-03 | Fixed in HP-03 |
| AUD-008 | Low | `HelloDeploy/apps/worker/src/deployment/dockerfile-generator.js` (`node:22-alpine`) | Hosting is pinned to Node 22, whose support ends in April 2027 | Upgrade needed soon after launch | Build on Node 22, also test on Node 24 | HP-01 | CI runs both versions |
| AUD-009 | Medium | `HelloDeploy/packages/observability/src/audit.js` | The audit writer logs and continues when a write fails | Unsafe for financial records | Write financial audit entries in the same transaction | HP-01 | Fixed in HP-01 |

## Reuse

| Source | Use in HelloPay |
|---|---|
| `HelloDeploy/packages/security/src/{encryption,token,redact}.js` | Secret encryption, token hashing, log redaction |
| `HelloDeploy/packages/auth/src/password.js` | Argon2id password hashing |
| `HelloDeploy/apps/web/src/middleware/{csrf,rate-limit,session}.js` | Middleware patterns |
| `helloRun/src/services/ocr/ocr-preprocess.js` | Safe image inspection (HP-03) |
| `helloRun/src/services/ocr/ocr-engine.js` | Bounded Tesseract worker (HP-05) |

Code is copied and adapted. Sibling repositories are not modified.

## Threats and controls

| Threat | Control | Test IDs | Phase |
|---|---|---|---|
| Price manipulation | Amount fixed server-side when the origin project creates the session | T04 | HP-02 |
| Cross-tenant access | Project resolved from the credential; other tenants get 404 | T03 | HP-02 |
| Duplicate sessions | Unique idempotency key with request hash | T01, T02 | HP-02 |
| Open redirect | Return URL origin allowlist | T28 | HP-02 |
| Checkout token leakage | Hashed tokens, expiry, no token in logs, no referrer | T33 | HP-03 |
| Malicious upload | Decoded format check, byte and pixel limits, private storage | T27 | HP-03 |
| Admin compromise | Mandatory MFA, lockout, re-authentication, audit | T29 | HP-01 |
| Reused proof or credit | Candidate flags and unique allocation | T08, T10 | HP-06, HP-07 |
| Cap overshoot | Atomic conditional reservation | T11 | HP-04 |
| Webhook forgery, replay and SSRF | Signed timestamped events, egress checks | T24, T28 | HP-08 |
| Email overrun | Atomic shared permits | T19 to T22 | HP-09 |

## Unverified, blocking live use

- Commercial permission from MariBank and CIMB for the receiving accounts
- PayPal commercial eligibility, currencies and fees
- Resend plan, account sharing, usage reporting and reset time
- Business registration, tax, invoicing and privacy obligations
- Bank statement formats, needed for HP-07
- Production host capacity, DNS and backup destination

## Owner decisions made

- 2026-12-24: safety buffer of PHP 10,000 per bank, and new checkouts pause after 24 hours without a bank check.
- 2026-12-24: one person may run HelloPay. Risky approvals and refunds need a written reason and a new code. Bank money is typed in by hand until a statement file is available.

## Owner decisions still needed

| Decision | Needed before |
|---|---|
| R2 bucket for private evidence, and how long to keep proof images | HP-12 |
| Sample statement layouts, redacted | Statement import |
| Real receipts from each supported app, redacted, to measure reading | HP-12 |
| Resend account arrangement | HP-09 |
| Pilot flow confirmation | HP-11 |
| Hosting arrangement | HP-12 |
| Live activation | HP-13 |

# Full review, December 2026

Method: the server code, views, browser scripts, staging files, main documents and selected tests were read on 24 and 25 December 2026. Lint, `npm audit` and the GitHub CI history were checked. Only the names in `.env` and the kind of database host were read, never values. "Reproduced" means that a test failed before the fix.

| ID | Severity | Finding | Impact | Evidence | Phase | Status |
|---|---|---|---|---|---|---|
| R01 | High | `.env` sets `MONGODB_URI` twice and the last one, a remote database, wins. Nothing refused it. Unused Supabase and Resend secrets are loaded into every process | Development commands could write to a shared database | `src/config/index.js` | IMP-1 | Refused at startup. The owner must correct `.env` |
| R02 | High | Room at a second bank was never released after the payment was verified through the first | The bank slowly closes for good | `capacity.service.js`, `reconcile` | IMP-1 | Reproduced, fixed |
| R03 | High | Choosing a method after a credit was matched reserved room again | Money counted twice, and a second QR shown | `capacity.service.js`, `reserve` | IMP-1 | Reproduced, fixed |
| R04 | High | A record check that breaks stopped every alert | Monitoring goes blind without a sign | `monitor.service.js` | IMP-1 | Reproduced, fixed |
| R05 | High | After expiry the order stayed blocked until the next bank check, although the page said to start again | Customers cannot pay for up to a day | `checkout.ejs`, `cancelPayment` | IMP-1 | Reproduced, fixed |
| R06 | High | Staff access cannot be removed, and passwords and authenticators cannot be replaced | A former or compromised account stays active | `auth.service.js` | IMP-2 | Fixed |
| R07 | Medium | Project keys end after 90 days without a warning | A project's checkout stops | `project.service.js`, `checks.js` | IMP-2 | Fixed |
| R08 | Medium | Ten warning emails use up the day's alert allowance | A critical alert is not emailed | `queueAlertEmail` | IMP-2 | Fixed |
| R09 | Medium | A credit added to a checked earlier month is not compared again, and there is no fixed month-end copy | Old reports change silently | `recordTransaction` | IMP-3 | Fixed |
| R10 | Medium | Projects do not learn the amount of a partial refund | Wrong sales totals in the project | `webhooks/outbox.js` | IMP-3 | Fixed |
| R11 | Medium | Payments cannot be searched, and the audit log shows only 100 entries | Slow support, history out of reach | `payment.admin.js` | IMP-4 | Fixed |
| R12 | Medium | `ENCRYPTION_KEY` cannot be replaced | No recovery from a leaked key | `lib/crypto.js` | IMP-5 | Fixed |
| R13 | Medium | CI actions and images are not pinned, and recovery tests do not run in CI | Supply chain and recovery risk | `ci.yml`, `Dockerfile` | IMP-5 | Fixed locally. The new CI jobs have not run on GitHub yet |
| R14 | Low | Daily bank work is slow, and a form error uses up an authenticator code | Wasted time and mistakes | `limit.ejs` | IMP-4 | Fixed |
| R15 | Low | USD payments can be created although nobody can pay them | Dead checkout | `payment.input.js` | IMP-3 | Fixed |
| R16 | Low | Some documents are out of date, and some admin queries leave out the environment | Confusion | `method.admin.js` | IMP-6 | Fixed |
| R17 | High | A bank check could free an order whose money was already matched at another bank | The customer could be asked to pay twice | `capacity.service.js`, `reconcile` | IMP-1 | Found while testing R02, reproduced, fixed |
| R18 | Medium | The staging image did not contain `reset-sign-in.js`, so `staging.sh admin-reset` from IMP-2 could not work | A locked-out admin stays locked out | `Dockerfile` | IMP-5 | Found while building IMP-5, fixed, with a test |
