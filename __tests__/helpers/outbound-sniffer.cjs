/**
 * Preloaded into a spawned proxy with NODE_OPTIONS=--require. Records every
 * attempt to reach a non-loopback host and blocks it, so a test can assert
 * what the proxy tries to send on its own without any real network traffic.
 *
 * Writes one JSON line per attempt to process.env.RP_SNIFF_LOG:
 *   {"via":"fetch"|"http"|"https"|"socket","host":"api.relayplane.com","url":"..."}
 *
 * Covers global fetch (undici), node-fetch and anything else built on
 * http/https.request, plus a raw socket fallback for everything else.
 */
'use strict';

const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');

const LOG = process.env.RP_SNIFF_LOG;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0', '']);

function isLoopback(host) {
  if (host === undefined || host === null) return true;
  const h = String(host).toLowerCase();
  return LOOPBACK.has(h) || h.startsWith('127.');
}

function record(via, host, url) {
  if (!LOG) return;
  try {
    fs.appendFileSync(LOG, JSON.stringify({ via, host: String(host), url: url ? String(url) : undefined, ...(process.env.RP_SNIFF_STACK ? { stack: new Error().stack } : {}) }) + '\n');
  } catch {
    // never break the proxy under test
  }
}

const BLOCKED = new Error('outbound request blocked by the test sniffer');

// Global fetch (undici)
if (typeof globalThis.fetch === 'function') {
  const origFetch = globalThis.fetch;
  globalThis.fetch = function sniffedFetch(input, init) {
    let url;
    try {
      url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    } catch {
      return origFetch.call(this, input, init);
    }
    if (!isLoopback(url.hostname)) {
      record('fetch', url.hostname, url.origin + url.pathname);
      return Promise.reject(BLOCKED);
    }
    return origFetch.call(this, input, init);
  };
}

function hostOf(args) {
  const first = args[0];
  if (typeof first === 'string' || first instanceof URL) {
    try {
      const u = new URL(String(first));
      return { host: u.hostname, url: u.origin + u.pathname };
    } catch {
      return { host: undefined };
    }
  }
  if (first && typeof first === 'object') {
    const host = first.hostname || first.host;
    return { host: host ? String(host).split(':')[0] : 'localhost', url: `${host || 'localhost'}${first.path || ''}` };
  }
  return { host: undefined };
}

function wrapModule(mod, via) {
  for (const name of ['request', 'get']) {
    const orig = mod[name];
    mod[name] = function sniffedRequest(...args) {
      const { host, url } = hostOf(args);
      if (!isLoopback(host)) {
        record(via, host, url);
        // Same request object shape, pointed at a closed local port: the caller
        // sees an ordinary ECONNREFUSED instead of a crash.
        const cb = args.find((a) => typeof a === 'function');
        return orig.call(mod, { host: '127.0.0.1', port: 9, path: '/', method: 'GET' }, cb);
      }
      return orig.apply(mod, args);
    };
  }
}
wrapModule(http, 'http');
wrapModule(https, 'https');

// Last line of defence: any raw socket to a remote host is recorded and refused.
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function sniffedConnect(...args) {
  let opts = args[0];
  if (Array.isArray(opts)) opts = opts[0];
  let host;
  if (opts && typeof opts === 'object') host = opts.host;
  else if (typeof args[1] === 'string') host = args[1];
  const isPath = opts && typeof opts === 'object' && typeof opts.path === 'string';
  if (!isPath && !isLoopback(host)) {
    record('socket', host);
    return origConnect.call(this, { host: '127.0.0.1', port: 9 });
  }
  return origConnect.apply(this, args);
};
