/** Display text for email results. "Accepted" must never read as "delivered". */
export const EMAIL_DISPLAY = Object.freeze({
  queued: { label: 'Waiting to send', tone: 'pending' },
  waiting_quota: { label: 'Waiting for quota', tone: 'pending' },
  sending: { label: 'Sending', tone: 'review' },
  accepted: { label: 'Accepted, not confirmed', tone: 'review' },
  delivered: { label: 'Delivered', tone: 'success' },
  bounced: { label: 'Not delivered', tone: 'error' },
  failed: { label: 'Failed', tone: 'error' },
  suppressed: { label: 'Not sent, out of date', tone: 'expired' },
});

const PROBLEMS = Object.freeze({
  NO_LONGER_TRUE: 'The payment changed before it was sent',
  MAY_HAVE_BEEN_SENT: 'The payment changed. An earlier try may have arrived',
  OUTCOME_UNKNOWN: 'No clear answer. It may have arrived',
  GAVE_UP: 'Every try failed',
  BOUNCED: 'The address refused it',
  ON_SUPPRESSION_LIST: 'The provider blocks this address',
  PROVIDER_FAILED: 'The provider could not send it',
});
export const emailProblem = (code) => (code ? (PROBLEMS[code] ?? code.toLowerCase().replaceAll('_', ' ')) : '');

export const EMAIL_PAUSES = Object.freeze({
  DAILY: 'The daily limit is used up. Waiting emails go out after the reset.',
  MONTHLY: 'The monthly limit is used up. Waiting emails go out after the reset.',
  SETTLING: 'Almost at the limit. HelloPay checks the numbers again in a minute.',
  USAGE_UNKNOWN: 'The provider did not say how much is used, so nothing is sent. HelloPay asks again every minute.',
  ACCOUNT: 'The provider refused the key or the sender address. Fix that first.',
});
