import { describe, it, expect, beforeEach } from 'vitest';
import { BudgetManager, DEFAULT_BUDGET_CONFIG } from '../src/budget.js';
import { KillAudit, getKillAudit } from '../src/kill-audit.js';

describe('Guardrails budget summary - alerts_fired_last_7d', () => {
  let budget: BudgetManager;

  beforeEach(() => {
    budget = new BudgetManager({ ...DEFAULT_BUDGET_CONFIG });
  });

  it('test_getGuardrailsSummary_includes_per_key_caps', () => {
    budget.applyGuardrailsPatch({
      perKeyCapUsd: { 'sk-ant-abc': 10.0 },
    });
    const summary = budget.getGuardrailsSummary();
    expect(summary).toHaveProperty('per_key_caps');
    expect(summary.per_key_caps).toEqual({ 'sk-ant-abc': 10.0 });
  });
});

describe('KillAudit - countSince helper', () => {
  it('test_kill_audit_countSince_returns_count_after_date', () => {
    const audit = new KillAudit();
    audit.record({ timestamp: '2026-05-22T10:00:00.000Z', session_id: 's1', agent: 'a1', reason: 'manual', saved_usd: 0.5 });
    audit.record({ timestamp: '2026-05-28T10:00:00.000Z', session_id: 's2', agent: 'a2', reason: 'cap_exceeded', saved_usd: 1.0 });
    audit.record({ timestamp: '2026-05-29T10:00:00.000Z', session_id: 's3', agent: 'a3', reason: 'runaway_loop', saved_usd: 2.0 });
    const count = audit.countSince('2026-05-25T00:00:00.000Z');
    expect(count).toBe(2);
  });

  it('test_kill_audit_countSince_returns_zero_when_empty', () => {
    const audit = new KillAudit();
    const count = audit.countSince('2026-05-29T00:00:00.000Z');
    expect(count).toBe(0);
  });
});
