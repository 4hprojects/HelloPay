# HelloPay agent instructions

Baseline: owner approved the v1.0 plan on 12 December 2026. Approval covers planning and preparation, not live collections or a specific implementation audit. This package works with Codex and Claude Code. Start with README.md and docs/IMPLEMENTATION_PLAN.md. Documents are specifications unless docs/IMPLEMENTATION_PLAN.md records the phase as built.

## Required workflow
1. Inspect the actual repository, branches, package manifests, architecture, environment variable names (never values), existing Hello integrations and deployment topology. If no repository exists, report that and propose a scaffold. Do not create or mutate remote infrastructure during audit.
2. Write findings into docs/AUDIT_REPORT.md with evidence paths, severity, impact, reuse opportunities, dependencies, assumptions, and test gaps. Never invent findings.
3. Present a concise audit summary and phase-by-phase action plan, including changes to approved assumptions. Stop for owner approval of the action plan before implementation.
4. After approval implement one phase at a time, with focused tests, documentation, migration/rollback notes and a summary of changed files and decisions. Routine implementation choices may be made autonomously. Do not ask for confirmation on every ordinary change.
5. Escalate legal/provider restrictions, financial integrity ambiguity, irreversible migrations, secrets exposure, major security or scope changes. Fail closed; do not circumvent provider controls. Do not activate production, send real emails, move funds, deploy, change DNS or enable live credentials without separate authorization.
6. Update CHANGELOG.md and phase status after verified work. Never mark a test passed without executing it. Do not remove existing project functionality or modify HelloRun's capstone scope silently.

## Non-negotiable invariants
- Manual payment verification requires actual received funds, never just OCR or a screenshot.
- Bank caps are internal policy: PHP 250,000 gross incoming/month/account for MariBank and CIMB. Not bank permission or a regulatory safe harbor. Count external credits, pending exposure and reservations once. No refund or withdrawal restores gross usage.
- HelloPay owns payment emails. Payment status, project delivery and email delivery are independent. Resend initial cap 100 recipients/day and 3,000/month, shared account usage included. Persist excess until provider quota reset; no paid overage.
- Tenant scoping, integer minor units, signed webhooks, idempotency, private proof storage, no bank credentials/OTP collection, immutable financial audit history.
- Production blocked until business, bank and payment provider eligibility verified. Third-party merchant settlement excluded.
