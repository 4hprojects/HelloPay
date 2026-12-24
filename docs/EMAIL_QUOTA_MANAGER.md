# Resend quota and payment email manager

HelloPay is sole sender of payment-related emails. Origin projects send in-app notification independently after verified webhook/status reconciliation, not duplicate payment email. Initial internal limits 100 recipients/day and 3,000/month, subject to provider's stricter/current limits. Confirm actual Resend plan, usage API, recipient accounting, reset timezone and domains before production. Do not assume Philippine midnight or zero usage from other projects.

Required/high priority: verified, correction, rejected, refund/reversal where applicable. Optional proof receipt; instructions/reminders/expiration/promotions disabled initially. Branded templates, reference, amount, status, support link, no raw proof attachments. Avoid sending stale contradictory messages; retain audit record of suppression. Transactional outbox keyed by event+recipient+purpose, durable in MongoDB, BullMQ scheduling. Status queued, waiting_quota, sending, accepted, delivered, bounced, failed, suppressed. Accepted is not delivered.

Acquire shared account-wide daily AND monthly send permits atomically, using actual usage plus unresolved/in-flight reservations without double count. Coordinate other Resend senders via shared limiter or dedicate a permitted account; usage snapshots alone cannot guarantee no races with external senders. If usage/reset unknown, fail closed and queue. Count recipients, not requests; one recipient per payment notification by default. On provider quota response, defer until verified next applicable reset; do not hammer API. No paid overage. Transient failures backoff+jitter; ambiguous response keep reservation and reconcile provider/idempotency before retry. Permanent failures dead-letter. Verify signed provider delivery events and deduplicate. On restart recover leases and rebuild jobs from MongoDB. Dashboard shows actual/estimated usage, last sync, reset, queue age, accepted/delivered/bounced, failures and retry.

Acceptance: 125 verified with 100 available slots => 125 project confirmations (once webhook/poll succeeds), 100 eligible sends, 25 durable queued. Monthly remainder 3 => only 3 eligible even if day has 100. Restart preserves backlog; resume only when both limits allow. No payment status rollback. Test concurrent workers, external consumption, provider 429, reset, lost response and bounce.

## As built in HP-09

Only a pretend sender exists. It copies the Resend behaviour below, and no email leaves the machine. `RESEND_API_KEY` is never read.

**Resend facts, read from its documentation on 2026-12-24.** Not yet confirmed against a real account.
- Free plan: 100 emails a day and 3,000 a month for the whole account. Sent and received emails both count, and each recipient counts.
- The day resets at 00:00 UTC, which is 08:00 in Manila. The month's exact reset is reported by the API; the pages do not say whether it is a calendar month.
- `GET /usage` reports used, limit and reset time for the day and month. It needs a full-access API key.
- An idempotency key is remembered for 24 hours.
- Paid plans have no daily limit. Extra paid sending is off until an account admin turns it on. Leave it off.

**What is sent.** Payment verified, correction needed, proof rejected, refund sent (with the amount) and payment reversed. Nothing else, to save the quota. The email is written in the same transaction as the payment change, and its text is stored encrypted because it holds the customer's private checkout link.

**How the limit is kept.**
1. Before sending, HelloPay needs a usage report that is at most one minute old. Without a clear report nothing is sent.
2. It adds its own sends that the report may not include: sends in progress, sends without a clear answer, and sends accepted up to a minute before the report.
3. One send is taken from the quota in the same transaction that claims the email. All workers write to the same usage record, so they cannot take the last send together.
4. At the limit, emails wait in MongoDB until the reset time that the provider reported.

`RESEND_DAILY_CAP` and `RESEND_MONTHLY_CAP` are totals for the whole account, not for HelloPay alone. Lower them to leave room for other projects. They cannot go above 100 and 3,000. Another project can still use the last sends between two reports. Resend then refuses the email, and HelloPay waits for the reset.

| Answer | What HelloPay does |
|---|---|
| Quota used up | Waits for the reset, uses no try |
| Too many requests a second, or no connection | Tries again later, gives the send back |
| Timeout, dropped connection, server error | Tries again with the same key, keeps the send counted |
| Key or sender address refused | Pauses all email for 15 minutes, uses no try |
| Any other refusal | Fails, and an admin can send it again |
| No clear answer for 23 hours | Fails as unknown. An admin decides, because it may have arrived |

An email that is no longer true, such as a rejection that was reopened, is not sent. The row and an audit entry stay.

**Delivery reports** arrive at `POST /webhooks/email` with a Svix signature. Each report applies once, in any order. Accepted is never shown as delivered. Reports about other projects on the account are ignored and not stored.

**Before real sending:** owner approval, a verified sender domain, a real adapter, the account's own webhook secret, and an answer on which projects share the account.
