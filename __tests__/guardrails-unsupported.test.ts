/**
 * Smaller surface (maintenance mode, 2026-12-24): PATCH /control/budget used to
 * accept and echo guardrail settings the proxy never enforces (perSessionCapUsd,
 * perDayCapUsd, ladder, runawayRetries, runawayWindowSec, alerting) and GET showed
 * them back, plus an alerts_fired_last_7d that was always 0. A cost-control tool
 * must not store a limit it ignores. Now those fields are refused with
 * not_supported and nothing in the patch is saved; the summary lists only what
 * is enforced.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BudgetManager, DEFAULT_BUDGET_CONFIG, UNENFORCED_GUARDRAIL_FIELDS } from '../src/budget.js';

describe('PATCH /control/budget refuses settings the proxy does not enforce', () => {
  for (const [field, value] of [
    ['perSessionCapUsd', 5],
    ['perDayCapUsd', 50],
    ['ladder', [{ from: 'claude-opus-4-6', to: 'claude-sonnet-4-6', triggerPct: 80 }]],
    ['runawayRetries', 4],
    ['runawayWindowSec', 60],
    ['alerting', { telegram: true, telegramChatId: '1' }],
  ] as const) {
    it(`${field} is refused with not_supported and nothing is saved`, () => {
      const bm = new BudgetManager({ ...DEFAULT_BUDGET_CONFIG });
      const before = bm.getConfig();
      const r = bm.applyGuardrailsPatch({ [field]: value, perKeyCapUsd: { 'sk-x': 1 } });
      expect(r.ok).toBe(false);
      expect(r.error).toBe('not_supported');
      expect(r.fields).toEqual([field]);
      expect(bm.getConfig()).toEqual(before);
    });
  }

  it('the refused list is exactly the unenforced fields', () => {
    expect([...UNENFORCED_GUARDRAIL_FIELDS].sort()).toEqual(
      ['alerting', 'ladder', 'perDayCapUsd', 'perSessionCapUsd', 'runawayRetries', 'runawayWindowSec'],
    );
  });

  it('enforced settings still apply: perKeyCapUsd and sessionCapUsd', () => {
    const bm = new BudgetManager({ ...DEFAULT_BUDGET_CONFIG });
    expect(bm.applyGuardrailsPatch({ perKeyCapUsd: { 'sk-ant-abc': 10 }, sessionCapUsd: 2 }).ok).toBe(true);
    expect(bm.getConfig().perKeyCapUsd).toEqual({ 'sk-ant-abc': 10 });
    expect(bm.getConfig().sessionCapUsd).toBe(2);
    expect(bm.applyGuardrailsPatch({ sessionCapUsd: null }).ok).toBe(true);
    expect(bm.getConfig().sessionCapUsd).toBeNull();
  });

  it('rejects bad per-key caps and bad session caps', () => {
    const bm = new BudgetManager({ ...DEFAULT_BUDGET_CONFIG });
    expect(bm.applyGuardrailsPatch({ perKeyCapUsd: { 'sk-ant-abc': 0 } }).error).toBe('invalid_per_key_cap');
    expect(bm.applyGuardrailsPatch({ perKeyCapUsd: { 'sk-ant-abc': -1 } }).error).toBe('invalid_per_key_cap');
    expect(bm.applyGuardrailsPatch({ sessionCapUsd: -1 }).error).toBe('invalid_cap');
  });

  it('the summary lists only enforced limits', () => {
    const bm = new BudgetManager({ ...DEFAULT_BUDGET_CONFIG, sessionCapUsd: 3, perKeyCapUsd: { 'sk-a': 4 } });
    expect(bm.getGuardrailsSummary()).toEqual({ session_cap_usd: 3, per_key_caps: { 'sk-a': 4 } });
  });

  it('GET /control/budget no longer reports unenforced fields or a fake alert count', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'standalone-proxy.ts'), 'utf8');
    const start = src.indexOf("req.method === 'GET' && pathname === '/control/budget'");
    const block = src.slice(start, src.indexOf('return;', start));
    for (const gone of ['per_session_cap_usd', 'ladder:', 'runaway:', 'alerting:', 'alerts_fired_last_7d']) {
      expect(block, gone).not.toContain(gone);
    }
    expect(block).toContain('session_cap_usd');
    expect(block).toContain('per_key_caps');
  });

  it('budget status does not print a per-request cap the proxy never checks', () => {
    const cli = readFileSync(join(__dirname, '..', 'src', 'cli.ts'), 'utf8');
    expect(cli).not.toContain('Per-request: max');
  });
});
