// Reference receiver for a Hello project: verifies updates, applies each one once, and asks HelloPay when updates are missing.
// Collections: orders, inbox (one row per event ID), notifications (in-app messages).
import { isFromHelloPay } from './signature.js';

const MAX_BODY = 64 * 1024;
const POLL_FIRST_MS = 60_000;
const POLL_MAX_MS = 3_600_000;
// Nothing more to ask for. A later refund or reopened payment arrives as an update.
const SETTLED = ['verified', 'rejected', 'expired', 'cancelled', 'partially_refunded', 'refunded', 'reversed'];
const MESSAGES = {
  correction_required: 'We need a clearer payment receipt.',
  verified: 'Your payment is confirmed.',
  rejected: 'We could not confirm your payment.',
  expired: 'Your payment time ended.',
  partially_refunded: 'Part of your payment was refunded.',
  refunded: 'Your payment was refunded.',
  reversed: 'Your payment was reversed.',
};

/** `fetchStatus(paymentId)` calls GET /api/v1/payments/:id/status with the project key. */
export function createReceiver({ client, db, secrets, projectId, fetchStatus }) {
  const orders = db.collection('orders');
  const inbox = db.collection('inbox');
  const notifications = db.collection('notifications');

  /** Save the order before asking HelloPay for a payment, so an early update finds it. */
  const saveOrder = ({ orderId, amountMinor, currency }) =>
    orders.insertOne({ _id: orderId, amountMinor, currency, paymentId: null, state: 'new', stateVersion: 0, fulfilledAt: null, polls: 0, pollAt: null });

  const attachPayment = (orderId, paymentId) =>
    orders.updateOne({ _id: orderId }, { $set: { paymentId, polls: 0, pollAt: new Date(Date.now() + POLL_FIRST_MS) } });

  /** Apply a status from an update or from polling. Both go through here, so neither can fulfil an order twice. */
  async function apply(status, session) {
    const order = await orders.findOne({ _id: status.orderId }, { session });
    if (!order) {
      return 'unknown_order';
    }
    const matches =
      [null, status.paymentId].includes(order.paymentId) && order.amountMinor === status.amountMinor && order.currency === status.currency;
    if (!matches) {
      return 'mismatch'; // a person should look: never fulfil on a different amount or payment
    }
    if (status.stateVersion <= order.stateVersion) {
      return 'stale';
    }
    const change = { paymentId: status.paymentId, state: status.state, stateVersion: status.stateVersion };
    if (status.state === 'verified' && !order.fulfilledAt) {
      change.fulfilledAt = new Date(); // hand over the goods here, inside the same transaction
    }
    await orders.updateOne({ _id: order._id }, { $set: change }, { session });
    if (MESSAGES[status.state]) {
      await notifications.insertOne({ orderId: order._id, text: MESSAGES[status.state], createdAt: new Date() }, { session });
    }
    return 'applied';
  }

  const transact = (work) => client.withSession((session) => session.withTransaction(() => work(session)));

  /** Returns the HTTP status to answer. A 2xx is sent only after the event is stored. */
  async function receive(rawBody, headers) {
    if (!isFromHelloPay({ rawBody, headers, secrets })) {
      return 401;
    }
    const event = JSON.parse(rawBody.toString('utf8'));
    if (event.projectId !== projectId || event.schemaVersion !== 1) {
      return 422;
    }
    try {
      await transact(async (session) => {
        // Use the ID in the body: the header is not covered by the signature.
        await inbox.insertOne({ _id: event.eventId, type: event.type, receivedAt: new Date() }, { session });
        const outcome = await apply(event, session);
        await inbox.updateOne({ _id: event.eventId }, { $set: { outcome } }, { session });
      });
    } catch (error) {
      if (error.code !== 11000) {
        throw error;
      }
      // Seen before: already applied.
    }
    return 200;
  }

  /** Ask for orders that are still open, in case updates did not arrive. Run it every minute or so. */
  async function poll(now = new Date()) {
    const open = await orders.find({ paymentId: { $ne: null }, state: { $nin: SETTLED }, pollAt: { $lte: now } }).limit(50).toArray();
    for (const order of open) {
      const wait = Math.min(POLL_FIRST_MS * 2 ** (order.polls + 1), POLL_MAX_MS);
      await orders.updateOne({ _id: order._id }, { $set: { pollAt: new Date(now.getTime() + wait) }, $inc: { polls: 1 } });
      try {
        const { status, version, ...rest } = await fetchStatus(order.paymentId);
        await transact((session) => apply({ ...rest, state: status, stateVersion: version }, session));
      } catch {
        // HelloPay is unreachable: the next poll tries again.
      }
    }
    return open.length;
  }

  /** Node HTTP handler for the webhook address. */
  async function handle(req, res) {
    const answer = (status) => res.writeHead(status).end();
    try {
      if (req.method !== 'POST') {
        answer(405);
        return;
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) {
          answer(413);
          return;
        }
        chunks.push(chunk);
      }
      answer(await receive(Buffer.concat(chunks), req.headers));
    } catch {
      answer(500); // HelloPay tries again
    }
  }

  return { saveOrder, attachPayment, receive, poll, handle, orders, inbox, notifications };
}
