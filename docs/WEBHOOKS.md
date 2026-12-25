# Project notifications

HelloPay sends signed payment events; project owns order updates and in-app notification. Independent of email quota. Event names: payment.created, payment.submitted, payment.review_required, payment.correction_required, payment.verified, payment.rejected, payment.expired, payment.refunded, payment.reversed. Include eventId, schemaVersion, projectId, paymentId, orderId, state, stateVersion, amountMinor, refundedMinor, currency, occurredAt. No raw proof or unnecessary personal information.

Proposed signing contract: headers X-HelloPay-Event-Id, X-HelloPay-Timestamp (Unix seconds), X-HelloPay-Signature (hex HMAC-SHA256 of timestamp + '.' + exact raw body). Verify constant-time before parsing, timestamp tolerance proposed 300 seconds, rotate secrets with overlap. Each retry signs fresh timestamp but stable event ID. Receiver atomically deduplicates event ID and ignores stale state versions; fetch authoritative status when gaps or conflicts. Persist inbox before returning 2xx; transactionally apply order state and in-app notification, never double fulfill. TLS and allowlisted destinations, block SSRF including private IPs, redirects and DNS rebinding.

Durable transactional outbox, bounded exponential backoff/jitter, retries on transient failures, dead-letter + dashboard alert/manual replay. Permanent 4xx reviewed. First attempt target <=10 sec after approval. Origin polls unresolved payment status with backoff when webhook missing. Never roll back approval because webhook failed. Test invalid signature, replay, duplicates, out-of-order, downtime and recovery.

## As built in HP-08

- openapi.json holds the exact event format. `projectId` is the project's short ID, and `stateVersion` equals `version` in the status API. Ignore any version that is not higher than the stored one. Versions can skip numbers.
- `refundedMinor` is everything that already went back to the customer, by refund or reversal. It is 0 before that. A receiver that ignores unknown fields needs no change, so `schemaVersion` stays 1.
- The signing key is the whole secret, including `hp_whsec_`. The signature header has two values, split by a comma, for 24 hours after a secret is replaced. Accept either.
- Take the event ID from the body: the header is not signed.
- An update has 10 seconds to be answered. Waits between tries are 10 seconds, 30 seconds, 2, 10 and 30 minutes, then 2, 6 and 12 hours, each varied by up to 20 percent.
- Addresses need https and a public host name. Outside staging, http on localhost also works.
- Copy `examples/receiver/signature.js` into a project, and follow `examples/receiver/receiver.js` for storing, ordering and polling. Save the order before creating the payment, so an early update finds it.
