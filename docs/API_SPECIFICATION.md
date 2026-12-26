# REST API v1 (proposed contract)

HTTPS JSON, project-scoped server credentials, separate test/live keys. Authorization: Bearer project secret. Server resolves project from credential; reject conflicting projectId. Money is integer minor units, currency required. Require Idempotency-Key for creation; same key and canonical request returns same payment, different body returns 409. Validate order and allowed currency/amount. Never trust client/browser prices or redirect status.

| Method/path | Contract |
|---|---|
| POST /api/v1/payments | orderId, description, amountMinor, currency, customer{id,email}, allowlisted returnUrl; returns paymentId, state, checkoutUrl, expiry |
| GET /api/v1/payments/:id | authorized project payment, masked details |
| GET /api/v1/payments/:id/status | state, version, verifiedAt, notification status where appropriate |
| POST /api/v1/payments/:id/cancel | cancel an unpaid session, open or expired; refused after proof or once a transfer is matched; do not discard evidence/received money |
| GET /api/v1/payment-methods | project/currency/amount eligible methods, no private credentials |
| POST /checkout/:token/method | secure customer token, atomic reserve and display selected QR |
| POST /checkout/:token/proofs | multipart image + reference; attemptId, status; rate limit |
| GET /checkout/:token/status | minimal customer status |
| POST /admin/payments/:id/decision | RBAC, expectedVersion, action, reason, actual ledger ID for approval |
| POST /admin/statements | authorized file import, idempotent source hash |

Example request: `{"orderId":"HR-001","description":"Event bundle","amountMinor":109900,"currency":"PHP","customer":{"id":"demo","email":"customer@example.com"},"returnUrl":"https://hellorun.online/payments"}`. Example response: `{"paymentId":"HP-DEMO-1","status":"awaiting_payment","checkoutUrl":"https://hellopay.hellodeploy.online/checkout/DEMO","amountMinor":109900,"currency":"PHP"}`. Use opaque high-entropy tokens, expiry and scope; no real token in logs.

Errors: 400 malformed, 401 invalid credential, 403 disallowed scope, 404 unknown/other tenant, 409 conflict/capacity, 422 semantic mismatch, 429 rate limit, 503 unavailable/reconciliation stale. Return stable error code, safe message, correlationId. No private bank details or stack traces. Version event schemas, document OpenAPI during implementation and contract-test receivers. URL allowlists and network SSRF controls mandatory.
