# Architecture

```mermaid
flowchart TD
 P[Hello projects] -->|Scoped server API| A[Express API and EJS checkout]
 A --> M[(MongoDB authoritative records)]
 A --> R[(Private R2 evidence)]
 M --> O[Durable outbox and job records]
 O --> Q[Redis BullMQ execution]
 Q --> V[OCR normalization and risk worker]
 V --> M
 H[Human reviewer] --> A
 B[Actual bank or PayPal records] --> H
 Q --> W[Signed project webhooks]
 W --> P
 Q --> E[Quota controlled Resend]
 E --> U[Customer email]
```

Modular monolith first, separate worker processes for OCR and communications. Node.js supported LTS (audit compatibility; do not assume Node 20 remains supported), Express, EJS, vanilla JS/CSS, MongoDB Atlas replica-set transactions, MongoDB auth, Sharp/Tesseract.js, private R2, Redis/BullMQ, Resend, PM2 and Cloudflare Tunnel through HelloDeploy. OpenAPI, GitHub CI, Supertest, Vitest or Jest and Playwright after audit.

Suggested boundaries: modules/projects, checkout, providers, capacity, evidence, ocr, validation, reconciliation, payments, refunds, outbox, webhooks, email, reporting, auth, audit. Services own domain writes; HTTP controllers validate and delegate. Separate web, OCR, and notification worker processes with bounded concurrency. Use transactional outbox for state plus effects; MongoDB holds durable job metadata, Redis is disposable execution infrastructure. Rebuild jobs from DB after Redis loss. Use leases and unique keys, never assume exactly-once network delivery.

Environment isolation: dev/test/staging/live with separate credentials, database namespaces, R2 buckets/prefixes and webhook destinations. Test fixtures synthetic/redacted. No live sends by default. Fail closed on unknown account eligibility, stale reconciliation or unsafe quota. No DNS or server changes until separately approved.
