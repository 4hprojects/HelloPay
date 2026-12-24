# Checkout workflow

1. Origin project creates session server-side with expected order amount and currency. Redirect to opaque HelloPay token.
2. Display legal payee, project branding, summary, amount, reference, eligibility and terms. Select one authorized method; atomically reserve bank capacity before revealing authentic QR.
3. Provide QR save and copy amount instructions for same-device banking. Customer pays externally; warn against paying twice. For PayPal use eligible merchant flow and fixed currency/amount.
4. Collect reference and screenshot for manual payments; acknowledge immediately, process asynchronously. Existing paid customers may submit even if method becomes disabled. Support correction attempts and accessible status page.
5. Human reviewer checks actual received ledger; approve or reject/request correction. Project webhook and email queue independent. Return safely to allowlisted project URL; project verifies server state, not browser query params.

Proposed reservation 30 minutes, configurable. Expiry does not prove absence of payment. Release only under reconciliation policy, carry unresolved exposure conservatively, allow late proof review. Static QR remains usable outside HelloPay. Do not publish alternate QR or route around bank restrictions. If no eligible local option, show temporarily unavailable and support route.

States: created → awaiting_payment → proof_submitted → processing → pending_manual_verification/review_required → verified/correction_required/rejected. Corrections create new attempts. Expired/cancelled unpaid sessions may enter late review if funds actually received. Refund_pending, partially_refunded, refunded, reversed/disputed follow verified with explicit allowed transitions. Payment, proof, webhook and email statuses separate. Optimistic locking and append-only events. Mobile-first accessibility, no sensitive info in URLs, no account passwords or OTPs.
