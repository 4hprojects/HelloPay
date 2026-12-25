# Test and release matrix

Use synthetic/redacted fixtures and mock providers. Sandbox only by default. Unit, integration with transaction-capable MongoDB, worker/restart tests, contract tests, browser accessibility and security tests. Record command, date, commit, result, evidence and defect for each case. No live funds/email required.

| ID | Scenario | Expected |
|---|---|---|
| T01 | create retry same key/body | same session |
| T02 | changed body same key | 409 |
| T03 | wrong tenant/token | deny without disclosure |
| T04 | price tamper | server amount unchanged |
| T05 | genuine matching screenshot | manual review only |
| T06 | unreadable OCR | null fields, review/correction |
| T07 | wrong amount/currency/recipient | flag, no auto approval |
| T08 | reused screenshot/reference cross-project | candidate flag, no duplicate allocation |
| T09 | two distinct same amount credits | distinguish references, no false merge |
| T10 | simultaneous approve same ledger | exactly one allocation |
| T11 | concurrent near-cap reservation | no prospective overshoot |
| T12 | external incoming deposit | gross counted once |
| T13 | pending becomes actual credit | no double count |
| T14 | refund/withdrawal | gross unchanged |
| T15 | saved QR late credit after disable | accept proof, reconcile, alert |
| T16 | both banks disabled | no local new checkout |
| T17 | month rollover with unresolved exposure | carry and reconcile before reopen |
| T18 | stale/incomplete statement | pause new checkout |
| T19 | 125 verified, 100 free slots | 125 in-app updates, 25 durable queued |
| T20 | monthly quota 3 left | at most 3 eligible sends |
| T21 | competing email workers/external use | shared limit or fail closed |
| T22 | provider 429 and reset | defer, resume without overage |
| T23 | crash/ambiguous email response | recover, deduplicate |
| T24 | webhook signature/replay invalid | reject |
| T25 | webhook duplicate/out-of-order | one fulfillment, monotonic state |
| T26 | webhook downtime | retry/poll recovers |
| T27 | malicious image/oversize | reject safely |
| T28 | SSRF/open redirect | block |
| T29 | unauthorized config/refund | deny, audit |
| T30 | restore DB/Redis loss | recover jobs, reconcile ledger first |
| T31 | late/partial/overpayment | exception workflow, preserve actual funds |
| T32 | PayPal dispute/reversal | event, project review, original audit retained |
| T33 | expired/invalid proof token | deny safely, support recovery |
| T34 | mobile/keyboard access | accessible checkout and status |
| T35 | load targets | measure p95, first webhook attempt, worker saturation |

Release: all critical tests pass, no unresolved critical security/financial integrity issues, verified provider/legal eligibility, actual infrastructure capacity and recovery tested, owner signs off. Proposed RPO/RTO and SLA confirmed by evidence. No assertion of passing until executed.

## Results

Run on 2026-12-25, Node 22.23.1, local sandbox, synthetic data: `npm test` 263 passed, also on Node 24.24.0. `npm run test:e2e` 100 passed (16 more are screenshot captures, skipped by default). Every case has been run at least partly.

| ID | Result | Evidence |
|---|---|---|
| T01, T02, T03, T04 | Pass | tests/integration/api.test.js |
| T05 | Pass: a matching receipt only reaches manual review. Approval needs a bank credit | tests/integration/checkout.test.js, validation.test.js, review.test.js |
| T06 | Pass | tests/integration/ocr.test.js, tests/unit/validation.test.js |
| T07 | Pass on fictional receipts | tests/unit/validation.test.js, tests/integration/validation.test.js |
| T08 | Pass | tests/integration/validation.test.js, review.test.js |
| T09 | Pass | tests/integration/capacity.test.js, validation.test.js |
| T10 | Pass | tests/integration/review.test.js |
| T11, T12, T13, T14 | Pass | tests/integration/capacity.test.js, review.test.js |
| T15 | Pass: late proof and late money can be reviewed and approved, and unexplained credits raise an alert | tests/integration/checkout.test.js, capacity.test.js, review.test.js, monitoring.test.js |
| T16, T17, T18 | Pass | tests/integration/capacity.test.js |
| T19, T20, T21, T22, T23 | Pass with a pretend sender that follows the Resend documentation | tests/integration/email.test.js |
| T24, T25, T26 | Pass with the reference receiver | tests/integration/webhooks.test.js, tests/unit/webhook-rules.test.js |
| T27 | Pass | tests/integration/checkout.test.js |
| T28 | Pass | tests/unit/payment-rules.test.js, webhook-rules.test.js |
| T29 | Pass: page access denied and audited. Decisions and refunds denied to other roles | tests/integration/auth.test.js, review.test.js |
| T30 | Pass locally: database and proof images restored and matched, records agree, the copy is held until checked, and jobs, updates and emails recover. Without Redis, pages answer 503 and recover alone | scripts/rehearse-restore.sh, tests/integration/security.test.js, tests/integration/monitoring.test.js, ocr.test.js, webhooks.test.js, email.test.js |
| T31 | Partial: late money handled, wrong amounts never verify and stay recorded. Combined credits are not supported | tests/integration/review.test.js |
| T32 | Partial: disputes and reversals recorded by hand, with event, email and full history. No PayPal messages, because there is no PayPal connection | tests/integration/review.test.js, monitoring.test.js |
| T33 | Pass | tests/integration/checkout.test.js |
| T34 | Pass by automated checks. No screen reader or real phone tested | tests/e2e/checkout.spec.js |
| T35 | Pass on one development computer | scripts/load-test.js, RELEASE_REVIEW.md |
