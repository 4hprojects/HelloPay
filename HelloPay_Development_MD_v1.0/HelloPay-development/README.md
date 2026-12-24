# HelloPay

Approved planning baseline v1.0, 12 December 2026. Internal payment orchestration for 4HProjects and its Hello ecosystem. Proposed checkout URL: https://hellopay.hellodeploy.online (not verified deployed).

## Start here
Read AGENTS.md. Run an audit before writing application code. This package contains specifications, no runnable application, credentials, actual bank QR codes or production configuration.

## Scope
Manual QR Ph (MariBank/CIMB), eligible international PayPal payments, proof ingestion, OCR normalization, risk assessment, actual-funds human verification, bank reconciliation, bank capacity controls, signed project notifications and quota-aware Resend emails. HelloRun is the first pilot. Later: other Hello projects, approved PayMongo/Maya adapters. No custody, independent merchant settlement or unauthorized commercial collections.

## Document map
- PROJECT_REQUIREMENTS.md and ARCHITECTURE.md: baseline and component boundaries.
- DATABASE_SCHEMA.md and API_SPECIFICATION.md: persistence and contracts.
- CHECKOUT_WORKFLOW.md, PAYMENT_PROVIDERS.md, BANK_LIMIT_MANAGER.md: checkout.
- OCR_NORMALIZATION.md, INTELLIGENT_VALIDATION.md, PAYMENT_VERIFICATION.md, RECONCILIATION.md: financial integrity.
- WEBHOOKS.md and EMAIL_QUOTA_MANAGER.md: independent notification channels.
- ADMIN_DASHBOARD.md, SECURITY.md, TESTING_PLAN.md, DEPLOYMENT.md, INTEGRATION_GUIDE.md: operations.
- IMPLEMENTATION_PLAN.md, AUDIT_REPORT.md, CHANGELOG.md: execution and evidence.

All documents except root instructions and changelog are under docs/. The approved master plan is at https://docs.google.com/document/d/13Zu_y36v0Q-QD-pT-bAxDFGx3SV0Ds3Yxy1e1djiDJs/edit. Implementation defaults introduced in this package are proposals to validate in the audit, not verified provider rules.
