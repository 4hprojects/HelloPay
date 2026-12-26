# HelloPay

Approved planning baseline v1.0, 12 December 2026. Internal payment orchestration for 4HProjects and its Hello ecosystem. Proposed checkout URL: https://hellopay.hellodeploy.online (not verified deployed).

## Start here
Read AGENTS.md, then docs/IMPLEMENTATION_PLAN.md for phase status. HP-00 to HP-12 and the improvement phases IMP-1 to IMP-6 are built, with owner acceptance open: a local sandbox with admin sign-in, a payment API, customer checkout, monthly bank limits, receipt reading with automatic checks, approval, refund, dispute and reversal records based on bank money, signed updates to projects, customer emails through a pretend sender, reports with a month-end copy, staff accounts, and health alerts. It cannot take real money or send real email, and HelloRun is connected only on a local branch. See docs/RELEASE_REVIEW.md for what live use still needs.

## Run it locally
Needs Docker and Node 22.13 or later (`nvm use`).

```bash
npm install
npm run env:init         # writes .env with random secrets, never overwrites
npm run services:up      # MongoDB on 27019, test MongoDB on 27020, Redis on 6380
npm run seed:demo        # fictional project and sample payment methods
npm run dev              # http://localhost:4100
npm run worker           # in another terminal: reads uploaded receipts
npm run notifier         # in another terminal: sends updates to projects and (pretend) emails
npm run demo:receiver    # in another terminal: a pretend project that receives them
npm run demo:checkout    # in a second terminal: prints a checkout link
npm run admin:create -- you@example.com "Your Name" super_admin
npm run admin:grant -- you@example.com finance_admin   # to record bank money and refunds
npm run admin:grant -- you@example.com payment_admin   # to approve or reject payments
```

The demo banks close 24 hours after `seed:demo`. Run it again to reopen them.

Sign in at http://localhost:4100/admin/login. The first sign-in sets up an authenticator app.

## Check it
```bash
npm run lint
npm test                 # unit and integration
npx playwright install chromium-headless-shell
npm run test:e2e         # browser, accessibility and layout
npm run screenshots      # browser suite, and refreshes docs/screenshots/
npm run test:load        # speed with many customers, on its own temporary database
npm run test:scale       # speed of reports and checks with about five years of records
npm run staging:smoke    # the whole staging stack in containers, removed afterwards
npm run db:check         # financial records and proof images agree (only reads)
npm run db:rehearse      # encrypted backup, restore and comparison
```

Backups include the proof images in `var/evidence`. Keep a safe copy of `ENCRYPTION_KEY` and `BACKUP_PASSPHRASE`: without them, proof images, data and backups cannot be read.

## Scope
Manual QR Ph (MariBank/CIMB), eligible international PayPal payments, proof ingestion, OCR normalization, risk assessment, actual-funds human verification, bank reconciliation, bank capacity controls, signed project notifications and quota-aware Resend emails. HelloRun is the first pilot. Later: other Hello projects, approved PayMongo/Maya adapters. No custody, independent merchant settlement or unauthorized commercial collections.

## Document map
- PROJECT_REQUIREMENTS.md and ARCHITECTURE.md: baseline and component boundaries.
- DATABASE_SCHEMA.md and API_SPECIFICATION.md: persistence and contracts.
- CHECKOUT_WORKFLOW.md, PAYMENT_PROVIDERS.md, BANK_LIMIT_MANAGER.md: checkout.
- OCR_NORMALIZATION.md, INTELLIGENT_VALIDATION.md, PAYMENT_VERIFICATION.md, RECONCILIATION.md: financial integrity.
- WEBHOOKS.md and EMAIL_QUOTA_MANAGER.md: independent notification channels.
- RELEASE_REVIEW.md: security review, load results, owner checklist and what live use needs.
- OPERATIONS.md: daily work, alerts, backup and restore steps.
- ADMIN_DASHBOARD.md, SECURITY.md, TESTING_PLAN.md, DEPLOYMENT.md, INTEGRATION_GUIDE.md: operations.
- DESIGN_SYSTEM.md and screenshots/: visual design. openapi.json: API contract as built.
- IMPLEMENTATION_PLAN.md, AUDIT_REPORT.md, CHANGELOG.md: execution and evidence.

All documents except root instructions and changelog are under docs/. The approved master plan is at https://docs.google.com/document/d/13Zu_y36v0Q-QD-pT-bAxDFGx3SV0Ds3Yxy1e1djiDJs/edit. Implementation defaults introduced in this package are proposals to validate in the audit, not verified provider rules.
