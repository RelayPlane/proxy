/**
 * Unit tests for the proxy's browser and admin guard (admin-guard.ts).
 *
 * Threat model: the proxy listens on loopback, and any web page the user
 * visits can make requests to http://127.0.0.1:<port>. Before this guard,
 * every response carried `Access-Control-Allow-Origin: *` and GET /v1/config
 * returned ~/.relayplane/config.json verbatim (provider API keys included),
 * so any site could read the user's keys. Forwarders such as `tailscale serve`
 * also reached admin routes from other machines through a loopback socket.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  redactConfigForClient,
  classifyRoute,
  isAllowedOrigin,
  evaluateRequest,
  loadOrCreateAdminToken,
  readAdminToken,
  adminCookieName,
  type GuardInput,
} from '../src/admin-guard.js';

const TOKEN = 'a'.repeat(64);
const FAKE_ANTHROPIC_KEY = 'sk-ant-api03-' + 'x'.repeat(95);

function input(over: Partial<GuardInput> = {}): GuardInput {
  return {
    method: 'GET',
    pathname: '/v1/config',
    headers: { host: '127.0.0.1:4100' },
    port: 4100,
    adminToken: TOKEN,
    extraOrigins: [],
    allowedHosts: [],
    allowRemote: false,
    ...over,
  };
}

describe('redactConfigForClient', () => {
  it('drops provider API keys but keeps the fields the dashboard reads', () => {
    const cfg = {
      routing: { mode: 'auto', complexity: { simple: 'claude-haiku-4-5' } },
      attribution: { idleCloseSeconds: 300 },
      anomaly: { tokenExplosionUsd: 5 },
      providers: {
        anthropic: { accounts: [{ label: 'main', apiKey: FAKE_ANTHROPIC_KEY, priority: 1 }] },
        openai: { api_key: 'sk-proj-abc123abc123abc123' },
      },
      credentialPool: [{ id: 'acct-a', tenantId: 't1', source: 'oauth-file', path: '/home/u/.claude/.credentials.json' }],
      mesh: { enabled: true, apiKey: 'rp_live_secret_value_123456' },
      webhook: { url: 'https://hooks.example.com/x', secret: 'whsec_123' },
      misc: { note: FAKE_ANTHROPIC_KEY, bearer: 'Bearer abc', headers: { Authorization: 'Bearer z' } },
      refreshToken: 'r1', accessToken: 'a1', password: 'p',
    };
    const out = redactConfigForClient(cfg) as Record<string, any>;
    const text = JSON.stringify(out);
    expect(text).not.toContain('sk-ant-');
    expect(text).not.toContain('sk-proj-');
    expect(text).not.toContain('rp_live_secret');
    expect(text).not.toContain('whsec_');
    expect(text).not.toContain('Bearer');
    expect(out['refreshToken']).toBeUndefined();
    expect(out['accessToken']).toBeUndefined();
    expect(out['password']).toBeUndefined();
    expect(out['providers'].anthropic.accounts[0].apiKey).toBeUndefined();
    expect(out['providers'].anthropic.accounts[0].label).toBe('main');
    expect(out['routing'].mode).toBe('auto');
    expect(out['attribution'].idleCloseSeconds).toBe(300);
    expect(out['anomaly'].tokenExplosionUsd).toBe(5);
    expect(out['mesh'].enabled).toBe(true);
    expect(out['webhook'].url).toBe('https://hooks.example.com/x');
    // The input object is not mutated.
    expect(cfg.providers.anthropic.accounts[0]!.apiKey).toBe(FAKE_ANTHROPIC_KEY);
  });
});

describe('classifyRoute', () => {
  it('treats config, control, telemetry, runs and agent routes as admin', () => {
    for (const p of ['/v1/config', '/control/kill', '/control/status', '/v1/telemetry/runs', '/v1/runs', '/v1/runs/abc',
      '/api/runs/x', '/api/agents', '/v1/sessions', '/v1/traces', '/v1/memory/episodic', '/v1/credential-pool/status',
      '/v1/token-pool/status', '/v1/stats/live', '/v1/test/probe', '/v1/mesh/sync', '/v1/knowledge/stats',
      '/v1/policy-auto', '/v1/policy-nudge', '/v1/ollama/status', '/v1/tier', '/status']) {
      expect(classifyRoute('GET', p), p).toBe('admin');
    }
  });
  it('treats the dashboard bundle as dashboard', () => {
    for (const p of ['/', '/dashboard', '/dashboard/', '/dashboard/assets/app.js']) {
      expect(classifyRoute('GET', p), p).toBe('dashboard');
    }
  });
  it('treats model traffic and health as api', () => {
    expect(classifyRoute('POST', '/v1/messages')).toBe('api');
    expect(classifyRoute('POST', '/v1/chat/completions')).toBe('api');
    expect(classifyRoute('POST', '/v1/messages/count_tokens')).toBe('api');
    expect(classifyRoute('GET', '/v1/models')).toBe('api');
    expect(classifyRoute('GET', '/health')).toBe('public');
    expect(classifyRoute('GET', '/healthz')).toBe('public');
  });
});

describe('isAllowedOrigin', () => {
  it('allows only the proxy\'s own loopback origin plus configured extras', () => {
    expect(isAllowedOrigin('http://127.0.0.1:4100', 4100, [])).toBe(true);
    expect(isAllowedOrigin('http://localhost:4100', 4100, [])).toBe(true);
    expect(isAllowedOrigin('http://[::1]:4100', 4100, [])).toBe(true);
    expect(isAllowedOrigin('http://localhost:3000', 4100, [])).toBe(false);
    expect(isAllowedOrigin('https://evil.example', 4100, [])).toBe(false);
    expect(isAllowedOrigin('null', 4100, [])).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1:4100.evil.example', 4100, [])).toBe(false);
    expect(isAllowedOrigin('http://localhost:3000', 4100, ['http://localhost:3000'])).toBe(true);
  });
});

describe('evaluateRequest', () => {
  it('401s an admin route with no token, and never sets a wildcard CORS header', () => {
    const d = evaluateRequest(input());
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.status).toBe(401);
    expect(d.corsOrigin).toBeUndefined();
  });

  it('allows an admin route with the token header', () => {
    const d = evaluateRequest(input({ headers: { host: '127.0.0.1:4100', 'x-relayplane-admin-token': TOKEN } }));
    expect(d.allow).toBe(true);
  });

  it('rejects a wrong token of the same length', () => {
    const d = evaluateRequest(input({ headers: { host: '127.0.0.1:4100', 'x-relayplane-admin-token': 'b'.repeat(64) } }));
    expect(d.allow).toBe(false);
  });

  it('allows the dashboard cookie on a loopback Host', () => {
    const d = evaluateRequest(input({ headers: { host: 'localhost:4100', cookie: `x=1; ${adminCookieName(4100)}=${TOKEN}` } }));
    expect(d.allow).toBe(true);
  });

  it('refuses the cookie on a DNS name Host (DNS rebinding)', () => {
    const d = evaluateRequest(input({ headers: { host: 'attacker.example:4100', cookie: `${adminCookieName(4100)}=${TOKEN}` } }));
    expect(d.allow).toBe(false);
  });

  it('403s any request from a foreign web origin, even with a token', () => {
    for (const [method, pathname] of [['GET', '/v1/config'], ['POST', '/control/kill'], ['POST', '/v1/messages'], ['GET', '/']] as const) {
      const d = evaluateRequest(input({ method, pathname, headers: { host: '127.0.0.1:4100', origin: 'https://evil.example', 'x-relayplane-admin-token': TOKEN } }));
      expect(d.allow, `${method} ${pathname}`).toBe(false);
      if (!d.allow) expect(d.status).toBe(403);
      expect(d.corsOrigin).toBeUndefined();
    }
  });

  it('403s the opaque "null" origin (sandboxed iframes, file://)', () => {
    const d = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: { host: '127.0.0.1:4100', origin: 'null' } }));
    expect(d.allow).toBe(false);
  });

  it('reflects only an allowed origin', () => {
    const d = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: { host: '127.0.0.1:4100', origin: 'http://localhost:4100' } }));
    expect(d.allow).toBe(true);
    expect(d.corsOrigin).toBe('http://localhost:4100');
  });

  it('lets a local dev app (loopback origin, other port) call model routes but not admin routes', () => {
    const api = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: { host: '127.0.0.1:4100', origin: 'http://localhost:3000' } }));
    expect(api.allow).toBe(true);
    expect(api.corsOrigin).toBe('http://localhost:3000');
    const admin = evaluateRequest(input({ headers: { host: '127.0.0.1:4100', origin: 'http://localhost:3000', 'x-relayplane-admin-token': TOKEN } }));
    expect(admin.allow).toBe(false);
  });

  it('lets non-web clients (no Origin, or an editor webview scheme) use model routes', () => {
    expect(evaluateRequest(input({ method: 'POST', pathname: '/v1/messages' })).allow).toBe(true);
    const d = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: { host: '127.0.0.1:4100', origin: 'vscode-webview://abc' } }));
    expect(d.allow).toBe(true);
    expect(d.corsOrigin).toBeUndefined();
  });

  it('refuses model routes that arrive through a forwarder unless remote access is opted in', () => {
    const viaTailscale = { host: 'devbox.tail1234.ts.net:4100', 'x-forwarded-for': '100.64.0.9' };
    const blocked = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: viaTailscale }));
    expect(blocked.allow).toBe(false);
    if (!blocked.allow) expect(blocked.status).toBe(403);
    const viaIp = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: { host: '100.71.0.1:4100' } }));
    expect(viaIp.allow).toBe(false);
    const fwdOnly = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: { host: '127.0.0.1:4100', 'tailscale-user-login': 'someone@example.com' } }));
    expect(fwdOnly.allow).toBe(false);
    const optedIn = evaluateRequest(input({ method: 'POST', pathname: '/v1/messages', headers: viaTailscale, allowRemote: true }));
    expect(optedIn.allow).toBe(true);
  });

  it('serves the dashboard (and its cookie) only on a loopback or allowed Host', () => {
    const ok = evaluateRequest(input({ pathname: '/' }));
    expect(ok.allow).toBe(true);
    if (ok.allow) expect(ok.issueCookie).toBe(true);
    const ts = evaluateRequest(input({ pathname: '/', headers: { host: 'devbox.tail1234.ts.net:4100' } }));
    expect(ts.allow).toBe(false);
    const listed = evaluateRequest(input({ pathname: '/', headers: { host: 'devbox.tail1234.ts.net:4100' }, allowedHosts: ['devbox.tail1234.ts.net'], allowRemote: true }));
    expect(listed.allow).toBe(true);
  });

  it('keeps /health public', () => {
    expect(evaluateRequest(input({ pathname: '/health' })).allow).toBe(true);
  });
});

describe('admin token file', () => {
  let home: string;
  const savedEnv = { ...process.env };
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-admin-token-'));
    delete process.env['RELAYPLANE_ADMIN_TOKEN'];
  });
  afterEach(() => {
    process.env = { ...savedEnv };
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('creates a 0600 token once and reuses it', () => {
    const dir = path.join(home, '.relayplane');
    const t1 = loadOrCreateAdminToken(dir);
    expect(t1).toMatch(/^[a-f0-9]{64}$/);
    const file = path.join(dir, 'admin-token');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(loadOrCreateAdminToken(dir)).toBe(t1);
    expect(readAdminToken(dir)).toBe(t1);
  });

  it('honors RELAYPLANE_ADMIN_TOKEN', () => {
    process.env['RELAYPLANE_ADMIN_TOKEN'] = 'c'.repeat(40);
    const dir = path.join(home, '.relayplane');
    expect(loadOrCreateAdminToken(dir)).toBe('c'.repeat(40));
    expect(readAdminToken(dir)).toBe('c'.repeat(40));
  });
});
