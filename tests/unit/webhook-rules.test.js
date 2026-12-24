import '../helpers/env.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { isFromHelloPay } from '../../examples/receiver/signature.js';
import { isPublicAddress, parseDestination, safePost } from '../../src/lib/safe-post.js';
import { EVENT_TYPES } from '../../src/modules/webhooks/outbox.js';
import { MAX_ATTEMPTS, RETRY_MS, sign } from '../../src/modules/webhooks/webhook.service.js';

test('T28: only public addresses count as public', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111']) {
    assert.ok(isPublicAddress(address), address);
  }
  for (const address of [
    '127.0.0.1', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '192.0.0.8', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', '2001::1', 'example.com', '',
  ]) {
    assert.ok(!isPublicAddress(address), address);
  }
});

test('T28: an update address must be https with a public name, or this machine outside staging', () => {
  assert.equal(parseDestination(' https://shop.example.com/events ', { allowLocal: false }), 'https://shop.example.com/events');
  assert.equal(parseDestination('http://localhost:4200/events', { allowLocal: true }), 'http://localhost:4200/events');
  for (const url of [
    '', 'nonsense', 'http://shop.example.com/x', 'ftp://shop.example.com', 'https://localhost/x', 'https://intranet/x', 'https://127.0.0.1/x', 'https://0x7f.1/x', 'https://2130706433/x', 'https://[::1]/x', 'https://[2606:4700::1111]/x',
    'https://user:pass@shop.example.com/x', 'https://shop.example.com/x?token=1', 'https://shop.example.com/x#y', 'http://192.168.1.1/x', 'file:///etc/passwd', `https://shop.example.com/${'a'.repeat(500)}`,
  ]) {
    assert.throws(() => parseDestination(url, { allowLocal: true }), { code: 'INVALID_WEBHOOK_URL' }, url);
  }
  assert.throws(() => parseDestination('http://localhost:4200/events', { allowLocal: false }), { code: 'INVALID_WEBHOOK_URL' });
});

test('T28: a name that leads to a private network is never connected to', async () => {
  let hits = 0;
  const server = createServer((_req, res) => { hits += 1; res.end(); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const { port } = server.address();
  const answer = (...addresses) => (_name, _options, callback) => callback(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
  const post = (url, lookup, allowLocal = false) => safePost(url, { body: '{}', headers: {}, lookup, allowLocal });
  try {
    await assert.rejects(post(`https://shop.example.com:${port}/`, answer('127.0.0.1')), { code: 'DESTINATION_BLOCKED' });
    await assert.rejects(post(`https://shop.example.com:${port}/`, answer('8.8.8.8', '10.0.0.1')), { code: 'DESTINATION_BLOCKED' }, 'one private answer is enough');
    await assert.rejects(post(`https://shop.example.com:${port}/`, answer()), { code: 'DESTINATION_BLOCKED' });
    await assert.rejects(post(`http://localhost:${port}/`, answer('192.168.1.5'), true), { code: 'DESTINATION_BLOCKED' });
    assert.equal(hits, 0);
    assert.equal(await post(`http://localhost:${port}/`, answer('127.0.0.1'), true), 200);
    assert.equal(hits, 1);
  } finally {
    server.close();
  }
});

test('a redirect is not followed, and a silent or endless answer is cut off', async () => {
  let followed = 0;
  const server = createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/target' }).end();
    } else if (req.url === '/target') {
      followed += 1;
      res.end();
    } else if (req.url === '/endless') {
      res.writeHead(200);
      const timer = setInterval(() => res.write('x'.repeat(1000)), 5);
      res.on('close', () => clearInterval(timer));
    }
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const post = (path) => safePost(`http://127.0.0.1:${server.address().port}${path}`, { body: '{}', headers: {}, allowLocal: true, timeoutMs: 300 });
  try {
    assert.equal(await post('/redirect'), 302);
    assert.equal(followed, 0);
    assert.equal(await post('/endless'), 200);
    await assert.rejects(post('/silent'), { code: 'TIMEOUT' });
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('T24: the receiver accepts only a fresh, exact, correctly signed body', () => {
  const now = Date.now();
  const at = Math.floor(now / 1000);
  const body = '{"amountMinor":109900}';
  const check = ({ timestamp = at, signature = sign('right', timestamp, body), rawBody = Buffer.from(body), secrets = ['right'] } = {}) =>
    isFromHelloPay({ rawBody, secrets, now, headers: { 'x-hellopay-timestamp': String(timestamp), 'x-hellopay-signature': signature } });
  assert.ok(check());
  assert.ok(check({ timestamp: at - 299 }));
  assert.ok(check({ signature: `${sign('new', at, body)},${sign('right', at, body)}` }), 'old secret during a change');
  assert.ok(check({ secrets: ['other', 'right'] }));
  assert.ok(!check({ secrets: ['wrong'] }));
  assert.ok(!check({ secrets: [] }));
  assert.ok(!check({ rawBody: Buffer.from('{"amountMinor":109901}') }));
  assert.ok(!check({ timestamp: at - 301 }));
  assert.ok(!check({ timestamp: at + 301 }));
  assert.ok(!check({ timestamp: at - 10, signature: sign('right', at, body) }), 'a changed timestamp breaks the signature');
  for (const signature of ['', 'zz', sign('right', at, body).slice(0, 63), sign('right', at, body).toUpperCase(), `x,y,${sign('right', at, body)}`]) {
    assert.ok(!check({ signature }), signature);
  }
  for (const timestamp of ['', 'NaN', '1e9', '-5']) {
    assert.ok(!check({ timestamp, signature: sign('right', timestamp, body) }), String(timestamp));
  }
});

test('retries last about 21 hours, and OpenAPI lists every event', async () => {
  const hours = RETRY_MS.reduce((sum, wait) => sum + wait, 0) / 3_600_000;
  assert.ok(hours > 20 && hours < 22, String(hours));
  assert.equal(MAX_ATTEMPTS, 9);
  const document = JSON.parse(await readFile(new URL('../../docs/openapi.json', import.meta.url), 'utf8'));
  assert.deepEqual([...document.components.schemas.Event.properties.type.enum].sort(), [...new Set(Object.values(EVENT_TYPES))].sort());
});
