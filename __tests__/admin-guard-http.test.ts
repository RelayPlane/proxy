/**
 * End-to-end: a real spawned proxy must not hand provider keys to a web page,
 * must require the admin token on config/control routes, must not send a
 * wildcard CORS header, and must refuse requests forwarded from other
 * machines (e.g. `tailscale serve`) unless remote access is opted in.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  makeHome,
  spawnProxy,
  request,
  startMockAnthropicUpstream,
  passthroughAnthropicConfig,
  messagesBody,
  TEST_ADMIN_TOKEN,
  type SpawnedProxy,
  type MockAnthropicUpstream,
} from './helpers/p0-harness.js';

const FAKE_KEY = 'sk-ant-api03-' + 'k'.repeat(95);
const NO_TOKEN = { 'X-RelayPlane-Admin-Token': '' };

describe('proxy admin guard over HTTP', () => {
  let upstream: MockAnthropicUpstream;
  let proxy: SpawnedProxy;

  beforeAll(async () => {
    upstream = await startMockAnthropicUpstream();
    const { home } = makeHome({
      ...passthroughAnthropicConfig,
      providers: { anthropic: { accounts: [{ label: 'main', apiKey: FAKE_KEY, priority: 1 }] } },
    });
    proxy = await spawnProxy({ home, anthropicBaseUrl: upstream.url });
  }, 40_000);

  afterAll(async () => {
    await proxy?.stop();
    await upstream?.close();
  });

  it('GET /v1/config without the admin token is 401 and leaks nothing', async () => {
    const r = await request(proxy.port, '/v1/config', { headers: NO_TOKEN });
    expect(r.status).toBe(401);
    expect(r.text).not.toContain('sk-ant-');
  });

  it('GET /v1/config with the token returns config without any key', async () => {
    const r = await request(proxy.port, '/v1/config');
    expect(r.status).toBe(200);
    expect(r.text).not.toContain('sk-ant-');
    expect(r.text).not.toContain(FAKE_KEY);
    const cfg = r.json() as { providers?: { anthropic?: { accounts?: Array<Record<string, unknown>> } } };
    expect(cfg.providers?.anthropic?.accounts?.[0]?.['label']).toBe('main');
    expect(cfg.providers?.anthropic?.accounts?.[0]?.['apiKey']).toBeUndefined();
  });

  it('a foreign web origin gets 403 and no CORS header, even on /v1/config with a token', async () => {
    const r = await request(proxy.port, '/v1/config', { headers: { Origin: 'https://evil.example' } });
    expect(r.status).toBe(403);
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    expect(r.text).not.toContain('sk-ant-');
  });

  it('a CORS preflight from a foreign origin is refused', async () => {
    const r = await request(proxy.port, '/v1/config', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' },
    });
    expect(r.status).toBe(403);
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('never sends a wildcard CORS header', async () => {
    const health = await request(proxy.port, '/health', { headers: NO_TOKEN });
    expect(health.status).toBe(200);
    expect(health.headers['access-control-allow-origin']).toBeUndefined();
    const own = await request(proxy.port, '/health', { headers: { Origin: `http://localhost:${proxy.port}` } });
    expect(own.headers['access-control-allow-origin']).toBe(`http://localhost:${proxy.port}`);
  });

  it('a cross-site form POST cannot trip the kill switch', async () => {
    const r = await request(proxy.port, '/control/kill', {
      method: 'POST',
      body: { all: true },
      headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain', ...NO_TOKEN },
    });
    expect(r.status).toBe(403);
    const status = await request(proxy.port, '/control/status');
    expect(status.status).toBe(200);
    expect(JSON.stringify(status.json())).not.toMatch(/"killSwitch":\{"active":true/);
  });

  it('control routes need the token', async () => {
    const r = await request(proxy.port, '/control/status', { headers: NO_TOKEN });
    expect(r.status).toBe(401);
  });

  it('the dashboard sets an HttpOnly SameSite=Strict cookie that unlocks admin routes on localhost', async () => {
    const page = await request(proxy.port, '/', { headers: { ...NO_TOKEN, Host: `localhost:${proxy.port}` } });
    expect(page.status).toBe(200);
    const setCookie = ([] as string[]).concat(page.headers['set-cookie'] ?? []).join('\n');
    expect(setCookie).toMatch(/HttpOnly/);
    expect(setCookie).toMatch(/SameSite=Strict/);
    const cookie = setCookie.split(';')[0]!;
    const cfg = await request(proxy.port, '/v1/config', { headers: { ...NO_TOKEN, Host: `localhost:${proxy.port}`, Cookie: cookie } });
    expect(cfg.status).toBe(200);
    expect(cfg.text).not.toContain('sk-ant-');
    // The same cookie under a DNS name Host (DNS rebinding) is refused.
    const rebound = await request(proxy.port, '/v1/config', { headers: { ...NO_TOKEN, Host: `attacker.example:${proxy.port}`, Cookie: cookie } });
    expect(rebound.status).toBe(401);
  });

  it('refuses the dashboard and model calls forwarded from another machine', async () => {
    const viaTs = { ...NO_TOKEN, Host: `devbox.tail0000.ts.net:${proxy.port}`, 'X-Forwarded-For': '100.64.0.9' };
    const dash = await request(proxy.port, '/', { headers: viaTs });
    expect(dash.status).toBe(403);
    expect(dash.headers['set-cookie']).toBeUndefined();
    const msg = await request(proxy.port, '/v1/messages', { body: messagesBody('hi'), headers: viaTs });
    expect(msg.status).toBe(403);
    const cfg = await request(proxy.port, '/v1/config', { headers: viaTs });
    expect(cfg.status).toBe(401);
  });

  it('local model traffic with no Origin still works', async () => {
    const r = await request(proxy.port, '/v1/messages', { body: messagesBody('hello'), headers: NO_TOKEN });
    expect(r.status).toBe(200);
  });

  it('writes the admin token file with mode 0600', () => {
    const file = path.join(proxy.home, '.relayplane', 'admin-token');
    // The harness pins RELAYPLANE_ADMIN_TOKEN, so the proxy uses that and needs no file.
    if (fs.existsSync(file)) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(TEST_ADMIN_TOKEN.length).toBeGreaterThanOrEqual(16);
  });
});

describe('proxy admin guard: remote opt-in', () => {
  let upstream: MockAnthropicUpstream;
  let proxy: SpawnedProxy;

  beforeAll(async () => {
    upstream = await startMockAnthropicUpstream();
    const { home } = makeHome(passthroughAnthropicConfig);
    proxy = await spawnProxy({ home, anthropicBaseUrl: upstream.url, args: ['--allow-remote'] });
  }, 40_000);

  afterAll(async () => {
    await proxy?.stop();
    await upstream?.close();
  });

  it('serves forwarded model calls when --allow-remote is set, but admin routes still need the token', async () => {
    const viaTs = { 'X-RelayPlane-Admin-Token': '', Host: `devbox.tail0000.ts.net:${proxy.port}`, 'X-Forwarded-For': '100.64.0.9' };
    const msg = await request(proxy.port, '/v1/messages', { body: messagesBody('remote hi'), headers: viaTs });
    expect(msg.status).toBe(200);
    const cfg = await request(proxy.port, '/v1/config', { headers: viaTs });
    expect(cfg.status).toBe(401);
  });
});

describe('proxy admin token file', () => {
  let proxy: SpawnedProxy;

  beforeAll(async () => {
    const { home } = makeHome({});
    proxy = await spawnProxy({ home, env: { RELAYPLANE_ADMIN_TOKEN: '' } });
  }, 40_000);

  afterAll(async () => {
    await proxy?.stop();
  });

  it('creates ~/.relayplane/admin-token (0600) on first start and accepts it', async () => {
    const file = path.join(proxy.home, '.relayplane', 'admin-token');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const token = fs.readFileSync(file, 'utf8').trim();
    const ok = await request(proxy.port, '/v1/config', { headers: { 'X-RelayPlane-Admin-Token': token } });
    expect(ok.status).toBe(200);
    const bad = await request(proxy.port, '/v1/config', { headers: { 'X-RelayPlane-Admin-Token': TEST_ADMIN_TOKEN } });
    expect(bad.status).toBe(401);
  });
});
