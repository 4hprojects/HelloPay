# Phased implementation plan

Status (25 December 2026): HP-00 to HP-12 are built, and so are the improvement phases IMP-1 to IMP-6, all local and sandbox only. Owner acceptance is open. HP-13 needs its own release approval. Proposed eight-week part-time schedule is illustrative, not a deadline. Each phase requires tests and evidence before next dependent phase.

| Phase | Scope | Dependencies | Gate |
|---|---|---|---|
| HP-00 | Repo/infrastructure/provider audit, threats, reuse, action plan | none | owner approves audit action plan |
| HP-01 | scaffold, env isolation, DB, RBAC/MFA, CI, backup | 00 | auth and restore baseline |
| HP-02 | projects, scoped credentials, session API | 01 | idempotency/tenant contract tests |
| HP-03 | mobile checkout, QR configs, PayPal sandbox | 02 | method selection and proof path demo |
| HP-04 | bank capacity, atomic reservations, rollover | 03 | concurrency and stale reconciliation tests |
| HP-05 | private proof storage, Sharp/Tesseract worker | 03 | upload security, fixture OCR |
| HP-06 | normalization, validation, duplicate/risk | 05 | labeled fixture results, manual only |
| HP-07 | admin, reconciliation, allocation/refunds | 04,06 | actual funds and allocation tests |
| HP-08 | outbox, signed webhooks, receiver/poll | 07 | retries, replay and dedup |
| HP-09 | Resend quota, durable email queue | 07 | 125/100 scenario, monthly/restart tests |
| HP-10 | reporting, monitoring, backup/recovery | 07,08,09 | audit and operational checks |
| HP-11 | HelloRun sandbox pilot | 10 | end-to-end project confirmation |
| HP-12 | security, load and UAT | 11 | critical tests pass, owner review |
| HP-13 | controlled live activation | 12 + legal/provider gates | separate owner release approval |
| HP-14 | automated provider adapters | 13 + merchant eligibility | sandbox and provider-specific tests |

Per phase: record status, branch/commit, evidence paths, implementation decisions, tests run/results, migrations, rollback, known issues and next dependencies. Audit first; do not silently expand scope. Resolve routine choices autonomously after plan approval; escalate money/security/legal ambiguity. Do not execute live money movements. Proposed defaults to validate: 30-min reservation, 10MB upload, 90-day hot evidence, daily reconciliation, buffer, SLA, exact PayPal currency/fee policy, OCR thresholds and infrastructure capacity. No confirmed bank commercial permission or provider reset behavior yet.

## Improvement phases (review of December 2026)

The owner approved these on 2026-12-25 after a full review. The findings R01 to R18 are in AUDIT_REPORT.md. They are local and sandbox only, and do not replace HP-13.

| Phase | Scope | Status |
|---|---|---|
| IMP-1 | Safety and money correctness: R01 to R05, R17 | Built and tested locally |
| IMP-2 | Staff accounts and alerts: R06 to R08 | Built and tested locally |
| IMP-3 | Bookkeeping and project contract: R09, R10, R15 | Built and tested locally |
| IMP-4 | Daily work and checkout: R11, R14 | Built and tested locally |
| IMP-5 | Key replacement and supply chain: R12, R13, R18 | Built and tested locally. The new CI jobs have not run on GitHub yet |
| IMP-6 | Scale check and close-out: R16 | Built and tested locally |

## Phase record

| Phase | Status | Evidence |
|---|---|---|
| HP-00 | Complete, 2026-12-24 | AUDIT_REPORT.md |
| HP-01 | Built and tested locally. CI passes on GitHub with Node 22 and 24 | tests/integration/auth.test.js, scripts/rehearse-restore.sh |
| HP-02 | Built and tested locally | tests/integration/api.test.js, openapi.json |
| HP-03 | Built and tested locally, awaiting owner visual review. PayPal sandbox not connected: no credentials | tests/integration/checkout.test.js, tests/e2e, screenshots/ |
| HP-04 | Built and tested locally. Alerts and daily counts came in HP-10, entry correction in HP-07 | tests/integration/capacity.test.js, tests/unit/capacity-display.test.js, screenshots/admin-maribank.png |
| HP-05 | Built and tested locally. Proof stays on local disk until an R2 bucket exists | tests/integration/ocr.test.js, tests/unit/ocr-engine.test.js, screenshots/admin-payment.png |
| HP-06 | Built and tested locally on fictional receipts. Real layouts are open | tests/unit/validation.test.js, tests/integration/validation.test.js, tests/fixtures/receipts/fields.json, screenshots/admin-payment.png |
| HP-07 | Built and tested locally with hand-typed bank entries. Disputes and reversals came in HP-12. Statement import is open | tests/integration/review.test.js, screenshots/admin-review.png, admin-payment.png, admin-verified.png |
| HP-08 | Built and tested locally with a demo receiver. No real project is connected | tests/integration/webhooks.test.js, tests/unit/webhook-rules.test.js, examples/receiver/, screenshots/admin-updates.png |
| HP-09 | Complete locally with a pretend sender | tests/integration/email.test.js, EMAIL_QUOTA_MANAGER.md |
| HP-10 | Built and tested locally. Outside monitoring is open. Staging has scheduled backups, and IMP-3 added the month-end copy | tests/integration/monitoring.test.js, reports.test.js, tests/unit/csv.test.js, OPERATIONS.md, screenshots/admin-health.png, admin-reports.png |
| HP-11 | Built and tested locally. HelloRun commit 777c7fb on its local branch `feat/hellopay-shop-pilot`, off by default, not pushed | HelloRun tests/hellopay-shop.unit.test.js and hellopay-shop.integration.test.js, scripts/seed-hellorun.js |
| HP-12 | Security, load and dispute work done locally. Owner acceptance is open | RELEASE_REVIEW.md, tests/integration/security.test.js, review.test.js, scripts/load-test.js |
| Staging files | Ready and tested on one computer. Nothing is deployed | DEPLOYMENT.md, scripts/staging-smoke.js |
| HP-13 onward | Not started. Needs bank and legal permission and a separate release approval | RELEASE_REVIEW.md |

Decisions made while building:
- The `created` state is not stored. A payment starts as `awaiting_payment`, matching the API example.
- One order can hold one open payment. Expiry frees the order only if no QR was shown; otherwise the project or the customer must give the session up first, because the customer may already have paid. Since IMP-1 this also works after expiry. Before, the order stayed blocked until the next bank check, and the page gave wrong advice.
- Moving a payment to `verified` is refused in code unless an allocated bank credit exists, whoever asks.
- Sessions expire when next read, or within about 30 seconds while the notification worker runs.
- Checkout links do not expire for viewing status, so late payers can still send proof.
- Owner approved a PHP 10,000 buffer per bank and a 24-hour limit between bank checks on 2026-12-24. The cap can be lowered in settings but never raised above PHP 250,000.
- If a customer switches bank, both banks keep the amount reserved, because the first QR code may already have been paid.
- An expired checkout keeps its room until the next matching bank check. An unexplained credit of the same amount also keeps it.
- Proof that arrives after release is counted again, even past the cap.
- Once a credit is matched to a payment, no method can be chosen and no QR is shown. The page says that a transfer is being checked, not that the payment arrived, because only an approval says that.
- A payment that is paid through one bank gives up its room at other banks at their next matching check.
- Real QR codes stay blocked in the sandbox until live activation (HP-13).
- Receipt jobs run from MongoDB with leases, not BullMQ. One polling worker needs no second queue to rebuild after Redis loss. HP-08 uses the same pattern for project updates.
- HP-05 stores text as read. Turning it into amounts, references and dates is HP-06, and look-alike characters are never corrected silently.
- Proof images are encrypted with `ENCRYPTION_KEY`. Files from before HP-05 stay plain but still open, because the recorded hash is checked.
- VAL07 uses the same amount and time, not a perceptual hash. On the fictional receipts, a 32x32 difference hash gave distance 0 between two different receipts of one layout, and 27 between a receipt and its own smaller copy. It would accuse honest customers and miss copies. Two readable, different references clear a VAL07 match.
- Findings live inside one `proof_checks` record per proof and version, not in a separate `validation_findings` collection, so a result is always complete.
- References are compared through keyed hashes with look-alike characters made equal. This only finds candidates; the reference itself is never changed.
- The parser does not receive the expected payment, so it cannot be steered by it.
- Owner approved one-person operation on 2026-12-24: one person may record a credit and approve with it. The audit entry says when that happened. Risky approvals, refund requests and removing bank entries need a written reason and a new code.
- Money matched to a payment blocks rejection. Approve it, then refund it, so no received money is lost from the records.
- Removing a bank entry lowers gross, the only action that can. It also closes the bank until the bank's own total agrees, so it cannot be used to make room under the cap.
- `correction_required` can go back to review without a new proof, because money can arrive meanwhile.
- Internal steps send no update, so `stateVersion` can skip numbers. The steps are processing, waiting for manual verification, cancelled by the project or the customer, refund requested, refund cancelled and disputed.
- Updates are sent one at a time per project and to five projects at once, so a slow project delays only itself.
- Any answer other than 2xx, 408, 425, 429 or 5xx counts as a refusal and waits for an admin.
- The signature header holds two values for 24 hours after a secret is replaced. The event ID header is not signed, so receivers use the ID in the body.
- Super Admin and Payment Admin may send updates again. Only Super Admin may change an address or secret.
- Emails run from MongoDB with leases, like receipts and project updates, not BullMQ.
- Usage lives in one `email_usage` row per account instead of `email_usage_periods`. The provider's report names the period, so HelloPay never guesses a reset time.
- All emails have the same priority and go out oldest first. The optional "proof received" email is not built, because it would use up the quota.
- Super Admin and Payment Admin may see emails and send a failed one again. The customer's private link is hidden from them.
- The checks run in the web server and the notification worker under one shared lease, so each can report that the other stopped.
- Staff get an email only when a problem starts or gets worse, at most 10 a day, and 5 more for critical ones. The rest of the quota is for customers.
- A restored copy is on hold: it sends nothing and every bank is closed, until a Super Admin says what was checked and enters a new code.
- Sales are reported under the bank that received the money, not the one the customer first chose.
- Restore scripts always use the local container. `db:check` only reads and creates nothing.

- The HelloRun pilot covers platform shop orders only. Event fees go directly to organizers, which HelloPay may not collect.
- HelloRun keeps its HelloPay records in PostgreSQL in the same transaction as the order. The in-app notice is in MongoDB, so it follows and is repeated until it is stored.
- When HelloRun gives no answer about an earlier checkout, or HelloPay says it might be paid, the customer returns to that checkout instead of getting a new one.
- A reversal needs a money-out entry from the bank that received the payment, for everything that was left. It is stored with the refunds as its own kind.
- Projects are not told about a dispute, only about a reversal, because the money is still here. The status request does show it.
- Without Redis, limited pages answer 503 instead of running without limits.
- Choices for one bank run in turn inside the web server, only for speed.

Known issues in HP-12:
- Provider dispute messages are not received. A person records disputes and reversals by hand.
- A payment that is reversed after HelloRun shipped the order needs a person. HelloRun only shows the status.
- Load was measured on one development computer, not on a server.

Known issues in HP-11:
- Partial refunds stay `paid` in HelloRun, and its reports count the full amount. HelloPay sends `refundedMinor` since IMP-3, but HelloRun does not use it yet.
- Not tested against a hosted HelloPay or over HTTPS.
- On 2026-12-24 a HelloRun seed command wrote five sample users and three sample events into the local HelloPay database, because its address was still set in the shell. Only those sample records were removed.

Known issues in HP-10:
- If the machine or MongoDB is down, nothing alerts anyone. An outside service must watch `/readyz` before live use.
- Local backups are not scheduled, not copied elsewhere and never deleted automatically. Staging does all three, but the copy to R2 has not been used with a real bucket.
- Backup and restore work only with the local container. If the app uses a remote MongoDB, that database has no backup here.
- Reports read live records, so removing an old bank entry changes an old month. IMP-3 keeps a fixed copy of closed months.
- Bank and provider fees are not in the reports, because nothing records them.
- Machine checks measure the whole machine, not the limits of a container.
- On 2026-12-24 a development check connected to a remote MongoDB that had been added to `.env`, and created empty HelloPay collections and indexes there. No records were written. The scripts were changed so that this cannot repeat.

Known issues in HP-09:
- No real email has been sent. The Resend behaviour comes from its documentation, not from a test account.
- Received emails also count toward the Resend quota, so mail to the domain can use it up.
- `GET /usage` needs a full-access API key, which can also change the account. Keep it only on the server.
- Payments decided before HP-09 get no email.
- A payment can change in the second after the last check, so a customer may rarely get an outdated email.

Known issues in HP-08:
- Updates start when an address is set. Earlier changes are not sent, but projects can ask for the status.
- Delivery over real https to a public server has not been tested.

Known issues in HP-07:
- Approval trusts the person who typed the bank entry. With one person, nobody else checks it.
- Money of the wrong amount cannot verify a payment. Record it, return it from the bank app, and record the money out.

Known issues in HP-06:
- Measured on ten fictional receipts, 60 fields: 58 exact, 1 left empty, 1 wrong (`IB` read as `1B`, marked unsure). This says nothing yet about real GCash, Maya, MariBank or CIMB receipts.
- Thresholds (80 percent word certainty, 10 minutes of clock difference) are provisional.
- An edited image with a new reference and time passes the receipt checks. Only the bank record can expose it, which is why approval needs HP-07.
- The sending app is not identified. Tagalog month names are not read. Dates such as 03/04/2027 stay unknown.

Known issues in HP-05:
- On five fictional receipts, 16 of 17 fields were read exactly. `IB20261224000817` was read as `1B20261224000817`. Real bank and e-wallet layouts have not been tested.
- Only English language data is included. Tagalog labels in Latin letters were read correctly in one sample.
- The worker used about 390 MB of memory while reading, more than the 256 MB HelloDeploy default (AUD-003).
- If no worker runs, proofs wait in `proof_submitted`. System health shows this since HP-10. The worker needs a supervisor that restarts it.

Known issues in HP-04:
- Many abandoned checkouts can fill a bank until the next check. Checking more often frees the room.

Rollback: these phases have no deployed data. HP-12 adds a `kind` field to refunds; code from before HP-12 would show a reversal as a refund. For HP-11, turn off `HELLOPAY_SHOP_ENABLED` in HelloRun and keep its tables. Return to an earlier commit and use a new database. The only migration is in HP-07: startup replaces one index on bank_reconciliations, and can run again safely. HP-04 only adds collections: receiving_accounts, bank_usage_periods, checkout reservations, bank transactions and bank reconciliations. HP-05 adds ocr_jobs and ocr_results. HP-06 adds proof_checks, filled for older proofs when the worker starts. HP-07 adds transaction_allocations and refunds. HP-10 adds worker_heartbeats, system_state, alerts and operation_records. Code from before HP-10 ignores the hold on a restored copy, so do not run it there. HP-09 adds email_outbox, email_usage, email_events and mock_provider_emails; earlier code ignores them and sends no email. HP-08 adds webhook_deliveries and a webhook field on projects; code from before HP-08 ignores both and sends no updates. Code from before HP-07 would count removed bank entries again, so do not go back once an entry was removed. Code from before HP-05 cannot open encrypted proof images, so keep HP-05 or later once new proofs exist.

Rollback of IMP-1: no migration. Earlier code can read all its data. It shows a record check that broke as "records do not agree", and it cannot cancel expired payments.

Decisions in IMP-2:
- A reset changes the password and the authenticator together. With only one of them, somebody who knows the old password could set up the authenticator.
- Nobody can turn off or reset their own account on the Staff page. My account asks for the current password as well.
- A Super Admin who never signed in does not count as a way back in.
- Accounts are never deleted, because the audit log names them.

Rollback of IMP-2: it adds the field `mustChangePassword` to users. Earlier code ignores it, so a person could then keep a first password that another person has seen.

Decisions in IMP-3:
- Closing a month locks nothing. Money that really moved must always be recordable, so a later correction is allowed and shown instead.
- A credit typed in for a time that was already checked closes the bank, as removing a credit already did. The confirmed total was wrong.
- A month can be closed while some credits have no explanation. The closing says how many.
- A payment is refused when the project has no method in its currency, also for a new project that nobody gave a method yet. A method that is only turned off does not count as missing.

Rollback of IMP-3: it adds the collection `month_closings`. Earlier code ignores it and sends updates without `refundedMinor`.

Decisions in IMP-4:
- Search needs a whole payment ID, order ID or email address, so nobody can browse customers by typing a few letters. Support cannot search by email.
- "Money to explain" lists up to five unpaid payments with the same bank and exact amount, made before the money arrived. A person still chooses, and a match still does not verify a payment.
- The authenticator code is checked last. A form that fails for another reason leaves the code unused. A wrong code is still counted and refused as before.
- The time left on the checkout page is only a help. The server decides when a payment ends.

Rollback of IMP-4: it adds four indexes, on payments and on the audit log. Earlier code ignores them.

Decisions in IMP-5:
- The format of encrypted values did not change. Decryption tries the current key first, then the old ones, and the encryption itself proves which key fits.
- `scripts/rekey.js` is the only code that changes records in append-only collections. It changes only the encrypted fields in its list, keeps their content, and writes an audit entry. A test compares the list with the models.
- Hashes of references use `HASH_KEY`. It starts as the first encryption key and never changes, because the original text is needed to make new hashes. If that first key leaked, somebody who also has the database could test guesses of reference numbers.
- Encrypted backups are not changed. A backup from before a replacement needs the old key.
- Container images and CI actions are pinned to exact content. Dependabot proposes updates every week, and a person merges them.
- The image uses Node 24. CI still tests Node 22 and 24.

Rollback of IMP-5: without a key replacement, earlier code reads everything. After one, earlier code cannot read data that still has the old key, and it makes hashes that match nothing. Do not run code from before IMP-5 after a key replacement. Restore the backup that `rekey` made, together with the old key, instead.

Decisions in IMP-6:
- `npm run test:scale` measures with 60,000 payments, about five years at the monthly cap of two banks. Only one read was slow: the record check compared every payment with every refund, and the web server answered nobody for 1.3 seconds. It now takes 0.5 seconds at most in one step. Nothing else was changed for speed.
- The audit field `sameperson` keeps its spelling, because old audit entries cannot be changed.

Known issues after IMP-6:
- The record check reads everything in one transaction, which MongoDB ends after 60 seconds. It took about 3 seconds with five years of data on a development computer. Repeat the test on the real server.
- The new weekly CI job and Dependabot start only after a push to GitHub.
- HelloRun does not use `refundedMinor` yet.

Rollback of IMP-6: no data changes.
