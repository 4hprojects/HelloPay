# Changelog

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
