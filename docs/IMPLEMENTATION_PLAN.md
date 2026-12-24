# Phased implementation plan

Status (24 December 2026): HP-00 complete. Owner approved HP-01 to HP-03, local and sandbox only. HP-04 onward needs a further owner go-ahead. Proposed eight-week part-time schedule is illustrative, not a deadline. Each phase requires tests and evidence before next dependent phase.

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
