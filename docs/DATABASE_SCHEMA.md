# Database schema and invariants

This page is the approved baseline. The models in `src/modules` are what is built. Main differences: `proof_checks` replaces `validation_findings`; roles are stored inside `users`; `bank_reconciliations` replaces `bank_statements` until statements can be imported; `webhook_deliveries` and `email_outbox` hold both the message and its deliveries; `email_usage` is one row per account; settings are stored on the bank account and payment method. Added: `ocr_jobs`, `month_closings`, `alerts`, `operation_records`, `worker_heartbeats` and `system_state`.

Common fields: _id, environment, createdAt, updatedAt, version; projectId on tenant objects; accountId on bank ledger objects. Store UTC instants, period key Asia/Manila YYYY-MM, amounts as integer minor units (safe integer bounds or BSON Long), ISO currency. Never aggregate mixed currencies without recorded conversion.

| Collection | Key fields | Index / invariant |
|---|---|---|
| projects | slug, name, allowedReturnOrigins, webhookEndpoint, enabled | unique environment+slug |
| api_credentials | projectId, keyPrefix, secretHash, scopes, expiry | unique prefix; rotate/revoke |
| users, roles | auth hash, MFA, role grants, project scope | unique account identity |
| receiving_accounts | provider, maskedAccount, payee, QR asset version, capMinor, eligibility, reconcileAt | unique environment+account key |
| payment_methods | provider, accountId, currency, enabledProjects, min/max | account and currency |
| payments | projectId, orderId, idempotencyKey, requestHash, amountMinor, currency, accountId, state, customer contact, version | unique project+idempotency; project+order index; one active checkout policy |
| checkout_reservations | paymentId, accountId, periodKey, amountMinor, state, expiry | unique active reservation per payment; account/period/state |
| bank_usage_periods | accountId, periodKey, grossMinor, pendingMinor, reservedMinor, bufferMinor, version | unique account+period |
| proof_attempts | paymentId, objectKey, sha256, perceptualHash, inputReference, status | payment+attempt unique; hash index |
| ocr_results | proofId, engine/parserVersion, rawText, fieldConfidences, normalized | proof+version |
| validation_findings | paymentId, proofId, ruleId, severity, reason, version | payment+proof+rule+version |
| bank_statements | accountId, sourceHash, coverageStart/End, importedBy, status | account+hash unique |
| bank_transactions | accountId, sourceId, bankRef, receiptAt, grossMinor, currency, direction, fingerprint | unique account+stable bank reference when present; ambiguous fingerprint manual review |
| transaction_allocations | bankTransactionId, paymentId, allocatedMinor, actor, state | unique bankTransactionId for MVP single payment; partial/multi-credit requires explicitly audited allocation constraints |
| payment_events | paymentId, eventId, sequence, old/new state, actor, reason | unique eventId and payment+sequence |
| refunds | paymentId, amountMinor, state, actualTransferRef, approvers | unique confirmed refund transfer ref scoped to account |
| webhook_outbox / deliveries | eventId, destination, payloadVersion, lease, attempt, nextAt, state | unique event+destination; due index |
| email_outbox / deliveries | eventId, recipient, templateVersion, priority, idempotencyKey, providerId, nextAt, lease, state | unique event+recipient+template purpose; due index |
| email_usage_periods | providerAccount, periodType, periodKey, usage, reserved, resetAt | unique account+periodType+key |
| settings | scope, key, value, version | unique scope+key |
| audit_logs | actor, action, entity, redacted before/after, reason, correlationId | append-only; entity/date index |

## Atomic operations
Reserve capacity, bind payment and increment usage in one transaction using a conditional capacity predicate and version/retry. Convert reservation to pending exposure once. Reconciliation replaces matched exposure with gross credit exactly once. Approval locks payment and ledger record; verify actual received amount and currency, unique allocation, state event and both outbox records atomically. Avoid side effects inside retryable database transactions. Refund preserves original gross credit. Migration scripts must be repeatable with backup and rollback plans. Never TTL financial records; only disposable tokens/leases may expire automatically. Do not store actual secret keys or raw bank login data. Access tokens hashed; webhook signing secret encrypted/managed, not one-way hashed when required for signing.
