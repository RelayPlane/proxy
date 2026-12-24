/**
 * budget.perKeyCapUsd is enforced, end to end through the BUILT proxy.
 *
 * Before 1.9.72 PATCH /control/budget accepted perKeyCapUsd and GET showed it,
 * but no request was ever refused (found by the 2026-12-24 site-claims pass,
 * PR #393). Contract now: a key's cap is USD per UTC day, matched by the key the
 * client sends (longest prefix wins), and the request that would cross it gets
 * 429 key_budget_exceeded. Other keys are unaffected, spend survives a restart,
 * a PATCH applies at once, and concurrent bursts cannot overshoot.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  spawnProxy,
  startMockUpstream,
  startMockAnthropicUpstream,
  makeHome,
  request,
  messagesBody,
  passthroughAnthropicConfig,
  type MockUpstream,
  type MockAnthropicUpstream,
  type SpawnedProxy,
} from './helpers/p0-harness.js';

// 1000 prompt + 500 completion tokens of gpt-4o-mini = $0.00045 per call.
const CALL_USAGE = { prompt_tokens: 1000, completion_tokens: 500 };
const TWO_CALLS = 0.0009;

function config(budget: Record<string, unknown>): Record<string, unknown> {
  return {
    config_version: 4,
    telemetry_enabled: false,
    cache: { enabled: false },
    rateLimit: { models: { 'gpt-4o-mini': { rpm: 10000 } }, maxQueueDepth: 1000 },
    budget,
  };
}

let seq = 0;
function body(tag: string): Record<string, unknown> {
  return {
    model: 'gpt-4o-mini',
    max_tokens: 500,
    messages: [{ role: 'user', content: `${'x '.repeat(1500)} ${tag} #${process.pid}-${++seq}` }],
  };
}

const keyHeaders = (key: string): Record<string, string> => ({ Authorization: `Bearer ${key}`, 'X-RelayPlane-Bypass': 'true' });

describe('per-API-key cap on /v1/chat/completions', () => {
  let upstream: MockUpstream;
  let proxy: SpawnedProxy;
  let home: string;

  beforeAll(async () => {
    upstream = await startMockUpstream();
    upstream.usage = CALL_USAGE;
    // No budget.enabled, no daily cap: the per-key cap alone must refuse.
    ({ home } = makeHome(config({ perKeyCapUsd: { 'sk-team-a': TWO_CALLS, 'sk-team-a-strict': 0.000001 } })));
    proxy = await spawnProxy({ home, env: { OPENAI_API_KEY: 'sk-dummy', RELAYPLANE_OPENAI_BASE_URL: upstream.url } });
  }, 30_000);

  afterAll(async () => {
    await proxy?.stop();
    await upstream?.close();
  });

  it('admits calls under the cap, then refuses the one over it with a clear 429', async () => {
    const before = upstream.calls.length;
    const a = await request(proxy.port, '/v1/chat/completions', { body: body('a1'), headers: keyHeaders('sk-team-a-111') });
    const b = await request(proxy.port, '/v1/chat/completions', { body: body('a2'), headers: keyHeaders('sk-team-a-111') });
    expect(a.status, a.text).toBe(200);
    expect(b.status, b.text).toBe(200);

    const c = await request(proxy.port, '/v1/chat/completions', { body: body('a3'), headers: keyHeaders('sk-team-a-111') });
    expect(c.status, c.text).toBe(429);
    expect(upstream.calls.length - before).toBe(2);
    expect(c.headers['x-relayplane-budget-exceeded']).toBe('key-cap');
    const j = c.json() as { type: string; error: string; key_prefix: string; cap: number; spent: number; resets_at: string };
    expect(j.type).toBe('key_budget_exceeded');
    expect(j.key_prefix).toBe('sk-team-a');
    expect(j.cap).toBe(TWO_CALLS);
    expect(j.spent).toBeCloseTo(TWO_CALLS, 9);
    expect(j.error).toMatch(/per-key daily cap/i);
    expect(j.error).not.toContain('sk-team-a-111'); // never echo the full key
    expect(Date.parse(j.resets_at)).toBeGreaterThan(Date.now());
  }, 30_000);

  it('a key that matches no prefix, or no key at all, is not affected', async () => {
    const other = await request(proxy.port, '/v1/chat/completions', { body: body('b1'), headers: keyHeaders('sk-team-b-222') });
    expect(other.status, other.text).toBe(200);
    const none = await request(proxy.port, '/v1/chat/completions', { body: body('n1'), headers: { 'X-RelayPlane-Bypass': 'true' } });
    expect(none.status, none.text).toBe(200);
  });

  it('the longest matching prefix wins', async () => {
    const r = await request(proxy.port, '/v1/chat/completions', { body: body('s1'), headers: keyHeaders('sk-team-a-strict-9') });
    expect(r.status, r.text).toBe(429);
    expect((r.json() as { key_prefix: string }).key_prefix).toBe('sk-team-a-strict');
  });

  it('GET /control/budget shows today\'s spend per capped key', async () => {
    const r = await request(proxy.port, '/control/budget');
    const j = r.json() as { per_key_caps: Record<string, number>; per_key_spend_today: Record<string, number>; per_key_window: string };
    expect(j.per_key_caps['sk-team-a']).toBe(TWO_CALLS);
    expect(j.per_key_spend_today['sk-team-a']).toBeCloseTo(TWO_CALLS, 9);
    expect(j.per_key_window).toBe('utc_day');
  });

  it('spend survives a restart: the capped key is still refused', async () => {
    await proxy.stopProcess();
    proxy = await spawnProxy({ home, env: { OPENAI_API_KEY: 'sk-dummy', RELAYPLANE_OPENAI_BASE_URL: upstream.url } });
    const r = await request(proxy.port, '/v1/chat/completions', { body: body('after-restart'), headers: keyHeaders('sk-team-a-111') });
    expect(r.status, r.text).toBe(429);
  }, 30_000);

  it('PATCH /control/budget applies a new per-key cap at once', async () => {
    const p = await request(proxy.port, '/control/budget', { method: 'PATCH', body: { perKeyCapUsd: { 'sk-team-c': 0.000001 } } });
    expect(p.status, p.text).toBe(200);
    const r = await request(proxy.port, '/v1/chat/completions', { body: body('c1'), headers: keyHeaders('sk-team-c-333') });
    expect(r.status, r.text).toBe(429);
  });

  it('PATCH rejects an empty prefix', async () => {
    const p = await request(proxy.port, '/control/budget', { method: 'PATCH', body: { perKeyCapUsd: { '': 5 } } });
    expect(p.status).toBe(400);
    expect((p.json() as { error: string }).error).toBe('invalid_per_key_cap');
  });

  it('PATCH refuses settings the proxy does not enforce, with a clear 400, and saves nothing', async () => {
    const p = await request(proxy.port, '/control/budget', {
      method: 'PATCH',
      body: { runawayRetries: 2, perKeyCapUsd: { 'sk-team-z': 9 } },
    });
    expect(p.status).toBe(400);
    const j = p.json() as { error: string; fields: string[]; message: string };
    expect(j.error).toBe('not_supported');
    expect(j.fields).toEqual(['runawayRetries']);
    expect(j.message).toMatch(/does not enforce/);
    const g = await request(proxy.port, '/control/budget');
    const gj = g.json() as Record<string, unknown>;
    expect((gj.per_key_caps as Record<string, number>)['sk-team-z']).toBeUndefined();
    for (const gone of ['per_session_cap_usd', 'ladder', 'runaway', 'alerting', 'alerts_fired_last_7d']) {
      expect(gj, gone).not.toHaveProperty(gone);
    }
    expect(gj).toHaveProperty('session_cap_usd');
  });

  it('a concurrent burst on a fresh key cannot overshoot its cap', async () => {
    await request(proxy.port, '/control/budget', { method: 'PATCH', body: { perKeyCapUsd: { 'sk-team-d': TWO_CALLS } } });
    upstream.delays.set('burst-d', 600);
    try {
      const before = upstream.calls.length;
      const codes = await Promise.all(Array.from({ length: 10 }, (_, i) =>
        request(proxy.port, '/v1/chat/completions', { body: body(`burst-d ${i}`), headers: keyHeaders('sk-team-d-444') }).then((r) => r.status)));
      expect(upstream.calls.length - before).toBeLessThanOrEqual(2);
      expect(codes.filter((c) => c === 429).length).toBeGreaterThanOrEqual(8);
    } finally {
      upstream.delays.delete('burst-d');
    }
  }, 30_000);
});

describe('per-API-key cap on native /v1/messages', () => {
  let upstream: MockAnthropicUpstream;
  let proxy: SpawnedProxy;

  beforeAll(async () => {
    upstream = await startMockAnthropicUpstream();
    const { home } = makeHome({ ...passthroughAnthropicConfig, budget: { perKeyCapUsd: { 'sk-ant-capped': 0.000001 } } });
    proxy = await spawnProxy({ home, anthropicBaseUrl: upstream.url });
  }, 30_000);

  afterAll(async () => {
    await proxy?.stop();
    await upstream?.close();
  });

  it('refuses a capped x-api-key before it reaches Anthropic and lets other keys through', async () => {
    const before = upstream.calls.length;
    const blocked = await request(proxy.port, '/v1/messages', { body: messagesBody('capped'), headers: { 'x-api-key': 'sk-ant-capped-1' } });
    expect(blocked.status, blocked.text).toBe(429);
    expect((blocked.json() as { type: string }).type).toBe('key_budget_exceeded');
    expect(upstream.calls.length).toBe(before);

    const ok = await request(proxy.port, '/v1/messages', { body: messagesBody('free'), headers: { 'x-api-key': 'sk-ant-other-2' } });
    expect(ok.status, ok.text).toBe(200);
    expect(upstream.calls.length).toBe(before + 1);
  }, 30_000);
});
