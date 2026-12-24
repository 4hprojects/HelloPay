# Product requirements

| ID | Requirement | Acceptance |
|---|---|---|
| FR01 | Project-scoped checkout sessions | Server prices, unique order/idempotency, safe return URL |
| FR02 | Manual bank QR and eligible PayPal | Only authorized methods displayed, no fabricated dynamic QR |
| FR03 | Bank capacity | PHP 250k gross monthly per bank, atomic reservations, external credits |
| FR04 | Proof upload | Private original, reference, secure retry and late proof support |
| FR05 | OCR normalization | Raw and normalized fields, missing values null, versioned parsers |
| FR06 | Risk validation | Explainable mismatch/duplicate flags, no screenshot auto-approval |
| FR07 | Human verification | Actual funds evidence and unique allocation, auditable decisions |
| FR08 | Reconciliation | Authorized statements/manual records, unmatched and reversal workflow |
| FR09 | Project notification | Signed webhook and polling, idempotent in-app notification |
| FR10 | Email | HelloPay only, daily 100/monthly 3000, persistent backlog, separate status |
| FR11 | Admin | RBAC, queue, configuration, audit, reports |
| FR12 | Provider evolution | Adapters support manual and automated methods without client rewrites |
| FR13 | Refunds/disputes | Controlled manual execution, actual evidence, separate financial events |
| FR14 | Production controls | Sandbox default, approval gates and per-project kill switches |

## Non-functional targets (proposed, test before release)
Mobile-first, WCAG 2.2 AA target, checkout p95 <2s excluding provider latency, first webhook attempt within 10 seconds of approval, asynchronous OCR, no duplicate allocation, RPO <=24h/RTO <=4h as provisional disaster targets (reconcile bank ledger before resuming writes). Least privilege, MFA for admin, project isolation, encrypted storage/transport, logs without financial secrets, tested backups. Asia/Manila internal calendar, UTC stored timestamps. PHP default, explicit currency and integer minor units.

## Exclusions and launch gates
No own wallet, automatic funds movement, payment screenshot-only approval, external merchant settlement, unauthorized personal bank business use, scraping private banking apps or collecting OTPs. Complete applicable registration/permits/tax and invoicing, confirm banks and PayPal commercial eligibility, verify Resend plan and account usage/reset, security/UAT, backup restore and owner release approval. Check official terms at launch. Internal caps are not evidence of bank approval.
