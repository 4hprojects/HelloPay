// Payment state machine, from docs/CHECKOUT_WORKFLOW.md.
// "created" is not stored: a payment is ready to pay as soon as it exists.
export const TRANSITIONS = Object.freeze({
  awaiting_payment: ['proof_submitted', 'expired', 'cancelled'],
  proof_submitted: ['processing', 'pending_manual_verification', 'review_required'],
  processing: ['pending_manual_verification', 'review_required'],
  pending_manual_verification: ['review_required', 'verified', 'correction_required', 'rejected'],
  review_required: ['pending_manual_verification', 'verified', 'correction_required', 'rejected'],
  correction_required: ['proof_submitted', 'review_required', 'rejected'],
  // Money may arrive after a session closes, so closed sessions can still enter review.
  // An expired session can be given up, which frees the order for a new one.
  expired: ['cancelled', 'review_required'],
  cancelled: ['review_required'],
  rejected: ['review_required'],
  verified: ['refund_pending', 'disputed', 'reversed'],
  refund_pending: ['verified', 'partially_refunded', 'refunded'],
  partially_refunded: ['refund_pending', 'disputed', 'reversed'],
  disputed: ['verified', 'partially_refunded', 'reversed'],
  refunded: [],
  reversed: [],
});

export const STATES = Object.freeze(Object.keys(TRANSITIONS));

export const canTransition = (from, to) => Object.hasOwn(TRANSITIONS, from) && TRANSITIONS[from].includes(to);

/** States in which a customer may add proof. Closed sessions accept late proof for review. */
export const PROOF_STATES = Object.freeze(['awaiting_payment', 'correction_required', 'expired', 'cancelled']);

/** States that are possible only after a bank credit was allocated to the payment. */
export const PAID_STATES = Object.freeze(['verified', 'refund_pending', 'partially_refunded', 'refunded', 'disputed', 'reversed']);
