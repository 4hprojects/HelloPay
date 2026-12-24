// POST to an address that an admin typed in, without letting it reach private networks.
import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { AppError } from './errors.js';

export const TIMEOUT_MS = 10_000;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

const blocked = new BlockList();
for (const range of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24',
  '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
]) {
  const [address, prefix] = range.split('/');
  blocked.addSubnet(address, Number(prefix), 'ipv4');
}
// These carry or stand for other addresses, or are reserved for documentation.
for (const range of ['2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20']) {
  const [address, prefix] = range.split('/');
  blocked.addSubnet(address, Number(prefix), 'ipv6');
}
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    return !blocked.check(address, 'ipv4');
  }
  return family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

const isLoopback = (address) => address === '::1' || (isIP(address) === 4 && address.startsWith('127.'));

/** Accept https with a public host name, or http on this machine outside staging. */
export function parseDestination(text, { allowLocal }) {
  const refuse = () =>
    new AppError(422, 'INVALID_WEBHOOK_URL', 'Use an address like https://example.com/hellopay/events, without a password, "?" or "#".');
  let url;
  try {
    url = new URL(String(text ?? '').trim());
  } catch {
    throw refuse();
  }
  const local = allowLocal && url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname);
  const named = url.protocol === 'https:' && url.hostname.includes('.') && isIP(url.hostname) === 0 && !url.hostname.startsWith('[');
  if ((!local && !named) || url.username || url.password || url.search || url.hash || url.href.length > 500) {
    throw refuse();
  }
  return url.href;
}

const failure = (code) => Object.assign(new Error(code), { code });

/**
 * Send `body` and return the HTTP status. Redirects are not followed and the answer is not read.
 * The address is checked in the same lookup that the connection uses, so DNS cannot change in between.
 */
export function safePost(destination, { body, headers, allowLocal = false, lookup = dnsLookup, timeoutMs = TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const url = new URL(parseDestination(destination, { allowLocal }));
    const local = url.protocol === 'http:';
    if (local && isIP(url.hostname) && !isLoopback(url.hostname)) {
      throw failure('DESTINATION_BLOCKED');
    }
    const checkedLookup = (hostname, options, callback) => {
      lookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) {
          callback(error);
        } else if (addresses.length === 0 || !addresses.every(({ address }) => (local ? isLoopback(address) : isPublicAddress(address)))) {
          callback(failure('DESTINATION_BLOCKED'));
        } else if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      });
    };
    const request = (local ? http : https).request(url, {
      method: 'POST',
      agent: false,
      lookup: checkedLookup,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
    });
    request.on('response', (response) => {
      resolve(response.statusCode);
      response.on('error', () => {});
      response.destroy();
    });
    request.on('error', (error) => reject(error.name === 'AbortError' || error.name === 'TimeoutError' ? failure('TIMEOUT') : error));
    request.end(body);
  });
}
