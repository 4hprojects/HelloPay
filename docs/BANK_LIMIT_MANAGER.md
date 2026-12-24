# Bank capacity manager

Approved initial internal cap: PHP 250,000 (25,000,000 minor units) per MariBank/CIMB account per calendar month Asia/Manila; combined nominal PHP 500,000, not a target or safe harbor. Track account-specific stricter external limits and commercial permission. No routing to evade monitoring.

Available = max(0, cap - gross reconciled incoming - unmatched pending exposure - active unmatched reservations - configured buffer). Use non-overlapping buckets. Gross includes external deposits and actual credits even if not linked to orders. Example: gross 225k, pending 10k, reserved 5k => 10k available before buffer. A 1,099 payment fits; 11k does not. Refund/withdrawal never reduces gross. Track daily/monthly counts and amounts, outgoing/refunds separately.

| Usage | Action |
|---|---|
| 50% | normal |
| 75% | dashboard reminder |
| 80% | admin alert |
| 90% | priority alert |
| 95% | capacity warning |
| 100% or prospective breach | disable new reservations |

Atomic reservation: check eligible account, current period, reconciliation freshness, cap and available count; conditionally increment reserved and create reservation in a DB transaction. Retry conflicts; idempotency prevents duplicate reservation. On proof, transfer reservation to pending once. On matched credit, increment gross once and remove matching pending/reservation exposure. On expired unpaid reservation, release only according to verified reconciliation; late payment risk remains. Actual unexpected credits recorded even beyond cap; suspend method and alert, investigate/refund under approved process. Keep existing proof submission open.

Rollover: first day of month 00:00 Asia/Manila, new period record not overwrite. Gross attributed to actual receipt period, unresolved exposure carried forward conservatively. Re-enable only after fresh reconciliation, capacity check and eligibility. Proposed daily reconciliation, exact stale threshold and buffer owner-approved during audit. Pause if statement coverage incomplete, stale, unknown or bank restriction. Static QR cannot be revoked; UI counters not real-time bank monitoring. Record every adjustment with source, actor and reason, no manual erasure of gross. Test race conditions and cross-month late credit.
