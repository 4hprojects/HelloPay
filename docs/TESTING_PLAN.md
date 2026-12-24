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
