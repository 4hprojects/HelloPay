// Writes docs/openapi.json. Edit this file, then run: node scripts/build-openapi.js
import { writeFile } from 'node:fs/promises';

const EVENT_TYPES = ['payment.created', 'payment.submitted', 'payment.review_required', 'payment.correction_required', 'payment.verified', 'payment.rejected', 'payment.expired', 'payment.refunded', 'payment.reversed'];

const API_ERRORS = {
  400: 'Malformed request',
  401: 'Missing, wrong, expired or revoked key',
  403: 'The key or project does not allow this',
  404: 'Unknown payment, or one that belongs to another project',
  409: 'Conflicts with an earlier request or the current state',
  422: 'Well-formed but not acceptable',
  429: 'Too many requests',
};

const text = (extra = {}) => ({ type: 'string', ...extra });
const amount = { type: 'integer', minimum: 100, maximum: 25000000, description: 'Integer minor units: 109900 means PHP 1,099.00' };
const returned = { type: 'integer', minimum: 0, maximum: 25000000, description: 'Money that already went back to the customer, by refund or reversal, in minor units. Added in December 2026.' };
const currency = text({ enum: ['PHP', 'USD'] });
const state = text({ enum: ['awaiting_payment', 'proof_submitted', 'processing', 'pending_manual_verification', 'review_required', 'correction_required', 'expired', 'cancelled', 'rejected', 'verified', 'refund_pending', 'partially_refunded', 'disputed', 'refunded', 'reversed'] });
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', required, properties, additionalProperties: false });
const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const json = (name) => ({ 'application/json': { schema: ref(name) } });
const errors = (...codes) => Object.fromEntries([401, 403, 429, ...codes].sort().map((code) => [code, { description: API_ERRORS[code], content: json('Error') }]));
const idParameter = { name: 'id', in: 'path', required: true, schema: text(), example: 'HP-DEMO234567' };

const status = { paymentId: text(), orderId: text(), status: state, version: { type: 'integer', minimum: 1, description: 'Increases with each state change. Ignore older versions.' }, amountMinor: amount, refundedMinor: returned, currency, verifiedAt: { type: ['string', 'null'], format: 'date-time' } };
const detail = { ...status, description: text(), customer: object({ id: text(), email: text({ description: 'Masked' }) }), returnUrl: text({ format: 'uri' }), expiresAt: text({ format: 'date-time' }), createdAt: text({ format: 'date-time' }) };

const document = {
  openapi: '3.1.0',
  info: { title: 'HelloPay API', version: '1.0.0-sandbox', description: 'Server-to-server only. Never call it from a browser or treat a customer redirect as proof of payment. Sandbox: no real money.' },
  servers: [{ url: 'http://localhost:4100/api/v1', description: 'Local sandbox' }],
  security: [{ projectKey: [] }],
  paths: {
    '/payments': {
      post: {
        summary: 'Create a payment session',
        description: 'Repeating a request with the same Idempotency-Key and body returns the same payment and checkout link.',
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: text({ minLength: 8, maxLength: 128 }) }],
        requestBody: { required: true, content: { 'application/json': { schema: ref('CreatePayment'), example: { orderId: 'HR-001', description: 'Finisher bundle', amountMinor: 109900, currency: 'PHP', customer: { id: 'demo', email: 'customer@example.com' }, returnUrl: 'https://hellorun.online/orders/HR-001' } } } },
        responses: { 200: { description: 'The payment already existed', content: json('CreatedPayment') }, 201: { description: 'Created', content: json('CreatedPayment') }, ...errors(400, 409, 422) },
      },
    },
    '/payments/{id}': { get: { summary: 'Read a payment', parameters: [idParameter], responses: { 200: { description: 'Payment', content: json('Payment') }, ...errors(404) } } },
    '/payments/{id}/status': { get: { summary: 'Read only the status', parameters: [idParameter], responses: { 200: { description: 'Status', content: json('Status') }, ...errors(404) } } },
    '/payments/{id}/cancel': { post: { summary: 'Cancel an unpaid payment', description: 'Works for awaiting_payment and expired, and frees the order for a new payment. Refused with NOT_CANCELLABLE once proof was sent or a transfer is being checked.', parameters: [idParameter], responses: { 200: { description: 'Cancelled', content: json('Status') }, ...errors(404, 409) } } },
    '/payment-methods': {
      get: {
        summary: 'List methods for an amount',
        parameters: [{ name: 'currency', in: 'query', required: true, schema: currency }, { name: 'amountMinor', in: 'query', required: true, schema: amount }],
        responses: { 200: { description: 'Methods', content: json('Methods') }, ...errors(422) },
      },
    },
  },
  webhooks: {
    paymentUpdate: {
      post: {
        summary: 'Payment update sent to the project',
        description: 'Check the signature before parsing: hex HMAC-SHA256, keyed with the whole signing secret, of the timestamp, a dot and the exact raw body. The header holds two signatures split by a comma for 24 hours after a secret is replaced: accept either. Refuse timestamps more than 300 seconds away. Store the event ID from the body, answer 2xx, and ignore repeats and older stateVersion values. stateVersion can skip numbers. Redirects are not followed. No answer in 10 seconds, 408, 425, 429 and 5xx are tried again for about 21 hours.',
        security: [],
        parameters: [
          { name: 'X-HelloPay-Event-Id', in: 'header', required: true, schema: text({ format: 'uuid' }), description: 'Not covered by the signature: use eventId from the body.' },
          { name: 'X-HelloPay-Timestamp', in: 'header', required: true, schema: text({ pattern: '^[0-9]+$' }) },
          { name: 'X-HelloPay-Signature', in: 'header', required: true, schema: text({ pattern: '^[0-9a-f]{64}(,[0-9a-f]{64})?$' }) },
        ],
        requestBody: { required: true, content: json('Event') },
        responses: { '2XX': { description: 'Stored, or already known' }, '4XX': { description: 'Refused. Not tried again until an admin sends it again' } },
      },
    },
  },
  components: {
    securitySchemes: { projectKey: { type: 'http', scheme: 'bearer', description: 'Project key, for example hp_test_...' } },
    schemas: {
      CreatePayment: object({ orderId: text({ pattern: '^[A-Za-z0-9._:-]{1,64}$' }), description: text({ maxLength: 140 }), amountMinor: amount, currency, customer: object({ id: text({ maxLength: 64 }), email: text({ format: 'email' }) }), returnUrl: text({ format: 'uri' }), projectId: text({ description: 'Optional. Must match the key.' }) }, ['orderId', 'description', 'amountMinor', 'currency', 'customer', 'returnUrl']),
      Status: object(status),
      Payment: object(detail),
      CreatedPayment: object({ ...detail, checkoutUrl: text({ format: 'uri', description: 'Secret link. Send it only to the customer and do not log it.' }) }),
      Methods: object({ methods: { type: 'array', items: object({ provider: text(), displayName: text(), kind: text({ enum: ['manual_qr', 'redirect'] }), available: { type: 'boolean' } }) } }),
      Event: object({ eventId: text({ format: 'uuid' }), type: text({ enum: EVENT_TYPES }), schemaVersion: { type: 'integer', const: 1 }, projectId: text({ description: 'Short project ID' }), paymentId: text(), orderId: text(), state, stateVersion: status.version, amountMinor: amount, refundedMinor: returned, currency, occurredAt: text({ format: 'date-time' }) }),
      Error: object({ error: object({ code: text(), message: text(), correlationId: text(), details: {} }, ['code', 'message', 'correlationId']) }),
    },
  },
};

await writeFile(new URL('../docs/openapi.json', import.meta.url), `${JSON.stringify(document, null, 2)}\n`);
