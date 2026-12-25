# Changelog

## IMP-6: scale check and close-out — 2026-12-25
- Added `npm run test:scale`: it times reports, lists and the financial record check with about five years of records.
- Fixed: the record check could stop the web server from answering for over a second with that much data.
- Lists of projects in the admin pages now show only the current environment.
- Documents were brought up to date, with a new list of what live use still needs in RELEASE_REVIEW.md.
- Verified locally: lint clean, 0 known vulnerabilities, 263 unit and integration tests on Node 22 and Node 24, 100 browser tests, the load and scale tests, the record check and the staging smoke test passed.

## IMP-5: key replacement and supply chain — 2026-12-25
- `ENCRYPTION_KEY` can be replaced. Old keys go in `ENCRYPTION_KEYS_OLD` and only open data. `scripts/rekey.js` closes all data and proof images again with the new key, and can be stopped and started again.
- Hashes that find repeated references have their own key, `HASH_KEY`. It must be set before old keys are used, and it must stay the same.
- Added `staging.sh key-new` and `staging.sh rekey`. The restore rehearsal also replaces the key of its copy.
- Container images and CI actions are pinned to exact content, and Dependabot proposes updates every week.
- The image uses Node 24.
- A new weekly CI job runs the restore rehearsal and the staging smoke test. It has not run on GitHub yet.
- Fixed: the staging image did not contain the script for `staging.sh admin-reset`.
- Verified locally: lint clean, 263 unit and integration tests, 100 browser tests, the restore rehearsal with a key replacement, and the staging smoke test passed.

## IMP-4: faster daily work and checkout polish — 2026-12-25
- Payments can be found by payment ID, order ID or full email address, and filtered by project and day.
- The audit log has filters for action, person, item and day, shows names of people, and has pages.
- The bank page starts with the daily tasks. Limit, buffer and pause moved to their own page.
- "Money to explain" suggests unpaid payments of the same amount, with the reference that the customer typed. Nothing is matched without a person.
- An authenticator code is no longer used up when a form fails for another reason.
- The checkout shows how much time is left, and the file chooser is easier to see.
- Verified locally: lint clean, 256 unit and integration tests and 100 browser tests passed.

## IMP-3: bookkeeping and project contract — 2026-12-25
- New Month end page under Reports: close a finished month after its bank checks, and keep a fixed copy of its totals. Later changes show, and the month can be closed again with a reason.
- A credit typed in for a time that was already checked now closes that bank until its total is checked again.
- Status answers and project updates have a new field, `refundedMinor`: the money that already went back to the customer.
- A payment is refused with `CURRENCY_NOT_AVAILABLE` when the project has no payment method for its currency. Before, the customer got a checkout that nobody could pay.
- Verified locally: lint clean, 249 unit and integration tests, 96 browser tests and the restore rehearsal passed.

## IMP-2: staff accounts and alerts — 2026-12-25
- New Staff page for Super Admins: add a person, add or remove roles, turn an account off or on, sign it out everywhere, or reset its sign-in. Each change needs a reason and a new code, and is audited.
- The last Super Admin who can sign in cannot be removed, also when two people try at the same moment.
- New My account page for everybody: change the password, make new recovery codes, or move to another authenticator.
- People added on the Staff page, and people whose sign-in was reset, must choose their own password first.
- Added `npm run admin:reset` and `staging.sh admin-reset` for a Super Admin who is locked out.
- System health warns 14 days before a project key in use expires, and is critical from 3 days before. The project page marks expired keys.
- Critical alerts have 5 emails a day of their own, so warnings cannot use them up.
- Verified locally: lint clean, 241 unit and integration tests and 90 browser tests passed.

## IMP-1: safety and money correctness — 2026-12-25
- Development refuses to start with a database on another machine, unless `ALLOW_REMOTE_DATABASE=true`. If `.env` sets `MONGODB_URI` twice, remove the wrong line.
- Fixed: after a customer switched bank and the first bank received the money, the second bank kept its room forever. Its next matching check now releases it, also for older payments.
- Fixed: choosing a method after a transfer was matched counted the money twice. The page now hides the QR and says not to pay again.
- Fixed: a bank check could free an order whose money was already matched at another bank.
- Fixed: a financial record check that broke stopped all alerts. It is now an alert itself and is tried again every 30 minutes.
- Customers who did not pay in time can press "I did not pay, start again". Projects can also cancel an expired payment. Bank room stays counted until the next bank check.
- Verified locally: lint clean, 231 unit and integration tests, 81 browser tests, the load test, the restore rehearsal and the financial record check passed.

## Off-site backups and test fix — 2026-12-24
- Staging can copy its encrypted backups to a private Cloudflare R2 bucket. The copies are compared after sending, and removing a file on the server does not remove its copy. It is off until the four `STAGING_R2_` settings are filled in.
- Added `staging.sh offsite` and `staging.sh offsite-fetch`. System health warns when a copy fails or is over 26 hours old.
- Fixed during testing: storing the copy result while a backup ran used up the memory of the backup container. The two now take turns, and its limit is 384 MB.
- Browser tests in CI use two workers, and their shared setup has its own 120-second limit. Before, the setup could pass 30 seconds and fail.
- Verified locally: lint clean, 222 unit and integration tests, 80 browser tests, the restore rehearsal and the staging smoke test passed. Not tested with a real R2 bucket.

## Staging files — 2026-12-24
- Added a container image and a private staging stack: web, receipt worker, notifier, MongoDB, Redis and a daily encrypted backup. `scripts/staging.sh` runs it. Nothing is deployed.
- The receipt worker has no internet access in staging, and only the web server has a port, on this computer only.
- Added `npm run staging:smoke`, which proves start, payment, backup, restore and rollback, then removes itself.
- Fixed: a very large photo could be refused as unreadable when the server has little temporary space. Damaged files are still refused.
- System health now warns about backups after 26 hours, so a daily job does not cause false alerts.


## HP-12 — 2026-12-24
- Finance Admins can mark a payment as disputed, close the dispute, or record that the bank took the money back. A reversal needs the actual money-out entry and never frees the monthly limit.
- Choosing a bank stays fast when many customers do it at once. The first load test found waits of up to 4.3 seconds; now the slowest was 1.1 seconds.
- Without Redis, pages now say that HelloPay is not available instead of showing an error, and recover alone.
- Added a security test over every admin page and action, and a load test (`npm run test:load`).
- Added RELEASE_REVIEW.md with the results, an owner checklist and what live use still needs.
- Verified locally: lint clean, 221 unit and integration tests passed on Node 22 and Node 24, 80 browser tests, the load test and the restore rehearsal passed.

## HP-11 — 2026-12-24
- Connected HelloRun platform shop orders to the sandbox on a local HelloRun branch. It is off by default, and event payments are unchanged.
- Added `npm run seed:hellorun`, which registers HelloRun locally and writes its settings to a private file.
- Verified locally in a browser: a synthetic HelloRun order was paid, reviewed and approved, and HelloRun showed it as paid within a second.

## HP-10 — 2026-12-24
- Added health checks once a minute: workers, waiting work, bank checks and limits, unexplained credits, backups, financial records and the server itself. Problems show on the new System health page and the overview.
- Super Admins get an email when a problem starts or gets worse, at most 10 a day, through the pretend sender.
- Added Reports: verified sales, refunds, waiting payments and daily bank money, by project, bank, currency and Manila day. Project Admins see only their own project.
- Added CSV files for payments, refunds and bank entries. Text that a spreadsheet would run as a formula is made harmless, customer details are left out, and each download is audited.
- Added a check that proves the financial records agree with each other (`npm run db:check`). It also runs every 6 hours.
- A restored copy now sends nothing and keeps every bank closed until a Super Admin has checked it.
- The restore rehearsal also checks the financial records and the hold, and its result is recorded.
- Backup refuses when the app uses a database that the script cannot save.
- Added OPERATIONS.md with daily and monthly work and the restore steps.
- Not built: outside monitoring, scheduled or off-site backups, a month-end snapshot.
- Verified locally on Node 22: lint clean, 212 unit and integration tests and 80 browser tests passed, live walkthrough with a stopped worker and restore rehearsal passed.

## HP-09 — 2026-12-24
- Customers now get an email when a payment is verified, needs a correction, is rejected, is refunded or is reversed. Each email is stored in the same transaction as the payment change.
- Emails go to a pretend sender. No email leaves the machine, `RESEND_API_KEY` is never read, and startup refuses any other sender.
- Sending stops at 100 a day and 3,000 a month for the whole account, including other projects. The rest wait in the database until the reset. Without clear usage numbers nothing is sent.
- A lost answer or a stopped worker does not send an email twice. Emails that are no longer true are kept back.
- Added signed delivery reports, so accepted, delivered and bounced are shown apart.
- Added the Emails page with usage, reset times, paused reasons, previews and a button to send a failed email again.
- Not built: real sending, the optional "proof received" email, and alerts.
- Verified locally on Node 22: lint clean, 193 unit and integration tests and 73 browser tests passed, live walkthrough and restore rehearsal passed.

## HP-08 — 2026-12-24
- Projects now receive signed payment updates. Each update is stored in the same transaction as the payment change, so neither exists without the other.
- Added a notification worker (`npm run notifier`). It sends updates, tries again for about 21 hours, and closes checkouts whose time has passed.
- Added an address and signing secret per project. A replaced secret keeps working next to the new one for 24 hours.
- Added the Project updates page: failed updates, the cause, and a button to send again. The overview shows failed and stuck updates.
- Updates cannot reach private networks and do not follow redirects.
- Added a reference receiver in `examples/receiver/` and a demo project (`npm run demo:receiver`) that applies each update once and asks for the status when updates are missing.
- Verified locally on Node 22: lint clean, 175 unit and integration tests and 64 browser tests passed, live walkthrough with a stopped receiver and restore rehearsal passed.

## HP-07 — 2026-12-24
- Payments can now be verified, but only against one recorded bank credit of the exact amount that no other payment uses. The credit, allocation, state change and audit entry are saved together.
- Added the verification queue and decisions: approve, ask for a better proof, reject, and open again. Receipts with differences need a written reason and a new authenticator code. A credit used by another payment blocks approval.
- Added refund records. HelloPay sends no money: a person makes the transfer, records it, and confirms the refund against it. Refunds cannot pass the verified amount and never free up the monthly limit.
- A mistyped bank entry can be removed with a reason and a code. It stays visible, and the bank closes to new checkouts until its total is checked again.
- A rejected payment frees its order after the next matching bank check. Before, the order stayed blocked.
- Fixed short admin pages spreading down the screen, and capped receipt line length because very long lines slowed the parser.
- Not built: statement file import, disputes and reversals, partial or combined credits.
- Verified locally on Node 22: lint clean, 155 unit and integration tests and 61 browser tests passed, live walkthrough and restore rehearsal passed.

## HP-06 — 2026-12-24
- Receipt text is now turned into amount, currency, reference, date, payee, account and status. Unclear values stay empty and are never filled in from the expected payment.
- Added checks VAL01 to VAL09: wrong amount, payee or date, unfinished transfers, reused references and images across projects, unsure reading, and missing or already used bank credits.
- Receipts with differences go to closer review. Every other receipt still waits for a person. No check can verify a payment.
- Each result is stored as an append-only, versioned record. The payment page checks again on every view, because later payments and bank entries can change the answer.
- VAL07 compares receipt details, not image similarity: measured image hashes could not tell an honest second receipt from a copy.
- Not built: layouts for specific banks and e-wallets, because no real receipts are available yet.
- Verified locally on Node 22: lint clean, 139 unit and integration tests and 52 browser tests passed, live walkthrough and restore rehearsal passed.

## HP-05 — 2026-12-24
- Added a separate receipt worker (`npm run worker`) that reads text from each proof with Tesseract.js. It runs on this machine; no image is sent elsewhere.
- Added a durable reading queue in MongoDB: one worker per job, three attempts, and recovery when a worker stops. A readable proof moves to manual review, an unreadable one to closer review. Neither verifies a payment.
- Proof images and the text read from them are now encrypted at rest. Every read checks the image against its recorded hash.
- Added a payment page that shows the proof beside its text to super, payment and finance admins. Each view is audited.
- Backups and the restore rehearsal now include proof images.
- Not built: R2 storage (no bucket yet) and automatic deletion of old proofs (needs a retention decision).
- Verified locally on Node 22: lint clean, 118 unit and integration tests and 52 browser tests passed, live walkthrough and restore rehearsal passed.

## HP-04 — 2026-12-24
- Added a monthly limit per bank: PHP 250,000 cap less a PHP 10,000 safety buffer. A checkout reserves its amount before any QR code appears, and parallel checkouts cannot pass the limit.
- Added bank records: money in and out, outside deposits, matching to a payment, and bank checks that must equal the bank's own total. Matching money does not verify a payment.
- New checkouts close when a bank is full, paused, unchecked for 24 hours, or in a new month that has not been checked. Proof is still accepted.
- Added the Bank limits admin pages and `npm run admin:grant`, because recording bank money needs the finance_admin role.
- Not built: sent alerts (usage levels show on admin pages only), daily counts, and correction of a mistyped bank entry.
- Verified locally on Node 22: lint clean, 105 unit and integration tests and 49 browser tests passed, live walkthrough and restore rehearsal passed.

## HP-03 — 2026-12-24
- Added the mobile-first checkout with the HelloPay design system, covering every payment state. It works without JavaScript.
- Added private proof upload with content, size and pixel checks, repeat protection and late proof review. Proof never verifies a payment.
- Added MariBank and CIMB with a marked sample QR, and PayPal as unavailable. Real QR codes cannot be added before HP-04.
- Added admin pages for projects, bank accounts and a read-only payment list.
- Darkened the pending, expired and unavailable colors and added a light focus color so every text pair reaches 4.5:1.
- Upload limits count per checkout link, because mobile customers often share one network address.
- Verified locally on Node 22: lint clean, 82 unit and integration tests and 43 browser tests passed, live walkthrough and restore rehearsal passed.

## HP-02 — 2026-12-24
- Added projects, return address allowlists and hashed project keys that expire, carry permissions and can be revoked.
- Added the payment API (create, read, status, cancel, methods) with idempotency, tenant isolation and docs/openapi.json.
- Added the payment state machine with version checks and append-only events. Moving a payment to verified is refused until HP-07.
- Verified locally on Node 22: lint clean, 60 tests passed, including T01 to T04 and the return address part of T28.

## HP-01 — 2026-12-24
- Added the Express application, fail-closed configuration, encrypted secrets, append-only audit log and health endpoints.
- Added admin sign-in with mandatory authenticator codes, one-time recovery codes, lockout, re-confirmation and project-scoped roles.
- Added encrypted backup, non-overwriting restore and a restore rehearsal, plus a CI workflow for Node 22 and 24 (not yet run on GitHub).
- Verified locally on Node 22: lint clean, 25 tests passed, restore rehearsal matched every collection, hash and index.

## HP-00 — 2026-12-24
- Audited this package and the sibling Hello repositories; findings are in docs/AUDIT_REPORT.md.
- Flattened the package to the repository root and removed identical duplicate documents.
- Added the design system as docs/DESIGN_SYSTEM.md.
- Owner approved the action plan for HP-01 to HP-03, local and sandbox only.

## v1.0-plan — 2026-12-12
- Owner approved master planning baseline.
- Prepared agent-neutral specification package with audit-first approval gate.
- Documented PHP 250,000 monthly internal cap per bank and independent quota-controlled email/project notification channels.
- No source code, live credentials, DNS, deployment, bank or payment transactions changed.
- Audit, implementation, provider eligibility and release verification pending.
