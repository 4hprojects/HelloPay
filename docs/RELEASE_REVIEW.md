# Release review (HP-12)

Run on 24 December 2026 on one development computer, in the local sandbox, with synthetic data. It does not approve live use. The security and load parts were brought up to date on 25 December 2026, after the improvement phases IMP-1 to IMP-6.

## Security

| Threat | Control | Evidence |
|---|---|---|
| Forged or reused proof | Approval needs an unused bank credit of the exact amount | review.test.js, validation.test.js |
| One credit used twice | Unique allocation and transfer records, tested in parallel | review.test.js (T10) |
| Changed price | The project sets the amount through the API | api.test.js (T04) |
| Leaked links and secrets | Tokens and keys are hashed or encrypted, and logs show only route names | auth, api and checkout tests, live runs |
| Access to another project | Every query is limited to the project, and other records look missing | api.test.js (T03), security.test.js |
| Missing guard on a new admin page | A test reads every declared admin route: 303 without sign-in, 403 without the page token, 403 for Support | security.test.js |
| Harmful image | Type, size and pixel limits, separate reading process, encrypted storage | checkout.test.js (T27) |
| Requests into private networks, open redirects | Address checks at sending time, registered return addresses | webhook-rules.test.js, payment-rules.test.js (T28) |
| Replayed or changed updates | Signature over exact bytes, five-minute limit, stored event IDs | webhooks.test.js (T24, T25) |
| Email over the quota | Shared counter, sending stops when usage is unknown | email.test.js (T19 to T23) |
| Stolen admin session | Required codes, lockout, short sessions, new code for risky actions | auth.test.js |
| Lost data | Encrypted backup, compared restore, restored copy on hold | rehearse-restore.sh (T30) |
| Former or compromised staff account | Turn off, sign out everywhere, remove roles or reset sign-in on the Staff page. The last Super Admin is protected | staff.test.js |
| Leaked encryption key | The key can be replaced and all data closed again | rekey.test.js, staging smoke test |
| Changed build parts | Images and CI actions pinned to exact content | supply-chain.test.js |
| Redis lost | Limited pages answer 503 and recover alone. Payments and jobs are not in Redis | security.test.js, live stop and restart |

`npm audit` reports 0 known vulnerabilities. No key or secret was found in the Git history.

Not done: an independent penetration test, and a review of the hosting setup.

## Load (T35)

`npm run test:load`: 60 customers, 20 at the same moment, everything on one computer with 8 processors.

| Step | p95 | Target |
|---|---|---|
| Open checkout | 120 ms | 2 s |
| Choose a bank and reserve | 1,124 ms | 2 s |
| Show QR | 55 ms | 2 s |
| Open checkout while receipts are read | 61 ms | 2 s |
| Approval to first project update | 878 ms | 10 s |
| Send a receipt | 1,864 ms | none set |

One receipt worker read 24 waiting receipts in 22.0 s, about one a second. Real photos may take longer.

The first run failed: 20 customers choosing the same bank waited up to 4.3 s, because their transactions collided. The web server now handles choices for one bank in turn. The database still enforces the limit.

`npm run test:scale` reads 60,000 payments, about five years of records: the financial record check takes about 3 s, a report for one year 0.3 s, a payments file for one year 0.6 s, and lists and searches under 0.2 s.

These numbers say nothing about a small server. Repeat both tests on the real host.

## Owner acceptance checklist

Do these yourself in the sandbox. HP-12 closes when each one is acceptable to you.

1. Pay a demo checkout on your own phone and on a computer.
2. Ask for a better proof, then send one as the customer.
3. Record bank money and approve with it. Try to approve without it.
4. Refund a payment, and mark another one as disputed.
5. Run a bank check, and pause one bank.
6. Read System health, Reports and one CSV file.
7. Pay a HelloRun shop order through HelloPay (steps in INTEGRATION_GUIDE.md).
8. Follow the restore steps in OPERATIONS.md once.
9. Add a person on the Staff page, then turn the account off.
10. Close last month under Reports, Month end.
11. Approve the look of the checkout, admin pages and emails.

## Needed before live use (HP-13)

- Written permission from MariBank and CIMB for business collections, and confirmed PayPal eligibility.
- Advice on tax, invoices, privacy and how long to keep receipts.
- Hosting: a server for the staging stack in DEPLOYMENT.md, HTTPS, off-site copies of the backups (prepared for Cloudflare R2, not yet used with a real bucket), and outside monitoring of `/readyz`.
- One chosen database with scheduled, off-site backups.
- A decision on the shared Resend account, then a real sending adapter and test.
- Tests with real, redacted receipts and one real bank statement.
- A push to GitHub and one good run of the weekly Recovery job.
- Owner sign-off on this page and a separate release approval.
