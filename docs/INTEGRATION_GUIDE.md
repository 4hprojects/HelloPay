# Integrating Hello projects

HelloRun first sandbox pilot. Audit existing order/registration schema and notifications; preserve URLs, current functionality and capstone scope/baseline. Feature flag integration, no live behavior changes without approval. Other projects: HelloDeploy support/hosting, HelloTasks premium/support, HelloUniversity resources, 4HProjects invoices. External organizer collections excluded pending approved merchant arrangement.

1. Register project with allowed return origins and HTTPS webhook endpoint; issue scoped test key and signing secret.
2. Origin server validates own order and price, calls POST /api/v1/payments with stable idempotency key, stores paymentId and state. Redirect customer to returned checkout URL.
3. Receive signed events using raw body verification and inbox deduplication. Match project/order/payment and expected amount/currency; apply monotonic version and transactionally update order plus in-app notification. Acknowledge only after durable record. Never confirm based on browser redirect or screenshot.
4. Poll unresolved statuses with backoff as recovery. Show verified immediately after webhook/poll, independent of email. HelloPay sends payment-related emails; disable duplicate originating project payment emails without disabling unrelated notifications.
5. Handle correction, rejection, expiration, refund and reversal per business rules. Do not create new checkout when existing payment might have been received without reconciliation.
6. Test sandbox end-to-end, outage/retry and duplicate scenarios. Owner approves staged rollout and live eligibility. Rollback feature flag retains historical references and reconciliation.

## Try the HelloRun pilot locally

The HelloRun side is on its local branch `feat/hellopay-shop-pilot`, in the folder `helloRun-hellopay`.

1. In HelloPay, run `npm run seed:demo` and then `npm run seed:hellorun`. The second command writes `var/hellorun.env`.
2. Copy those lines into HelloRun's `.env.development`, and apply its migration 030 to the local database.
3. Start HelloPay (`npm run dev`, `npm run worker`, `npm run notifier`) and HelloRun (`npm run dev:isolated`).
4. Open an unpaid platform shop order in HelloRun and choose Pay with HelloPay.
