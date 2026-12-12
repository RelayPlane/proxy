import { describe, it, expect } from 'vitest';
import { TokenPool } from '../src/token-pool.js';
import { isAnthropicAccountAuthFailure } from '../src/standalone-proxy.js';

const NOW = 1_700_000_000_000;

function makePool(): TokenPool {
  const pool = new TokenPool();
  pool.registerConfigAccounts([
    { label: 'dead', apiKey: 'sk-ant-oat01-dead', priority: 0 },
    { label: 'healthy', apiKey: 'sk-ant-oat01-healthy', priority: 1 },
  ]);
  return pool;
}

describe('TokenPool.markUnhealthy - immediate account quarantine + failover', () => {
  it('quarantines on the FIRST hard failure (unlike recordAuthFailure which needs 2)', () => {
    const pool = makePool();
    pool.markUnhealthy('sk-ant-oat01-dead', NOW);
    // Next selection skips the dead account and lands on the healthy one.
    const token = pool.selectToken(NOW);
    expect(token?.label).toBe('healthy');
  });

  it('returns null only when every account is quarantined', () => {
    const pool = makePool();
    pool.markUnhealthy('sk-ant-oat01-dead', NOW);
    pool.markUnhealthy('sk-ant-oat01-healthy', NOW);
    expect(pool.selectToken(NOW)).toBeNull();
  });

  it('recordSuccess clears the quarantine so a recovered account is usable again', () => {
    const pool = makePool();
    pool.markUnhealthy('sk-ant-oat01-dead', NOW);
    expect(pool.selectToken(NOW)?.label).toBe('healthy');
    // Account recovers (e.g. credit renewed / org re-enabled).
    pool.recordSuccess('sk-ant-oat01-dead');
    // Priority 0 is now available again and wins.
    expect(pool.selectToken(NOW)?.label).toBe('dead');
  });

  it('quarantine expires after ~1 hour on its own', () => {
    const pool = makePool();
    pool.markUnhealthy('sk-ant-oat01-dead', NOW);
    const afterQuarantine = NOW + 60 * 60 * 1000 + 1000;
    expect(pool.selectToken(afterQuarantine)?.label).toBe('dead');
  });
});

describe('isAnthropicAccountAuthFailure - what counts as an account being down', () => {
  it('treats 401 and 403 as account-level failures (OAuth org-disabled / no credit)', () => {
    expect(isAnthropicAccountAuthFailure(401)).toBe(true);
    expect(isAnthropicAccountAuthFailure(403)).toBe(true);
  });

  it('does NOT treat 429 (rate limit) or 200/500 as an auth/credit failure', () => {
    expect(isAnthropicAccountAuthFailure(429)).toBe(false);
    expect(isAnthropicAccountAuthFailure(200)).toBe(false);
    expect(isAnthropicAccountAuthFailure(500)).toBe(false);
  });

  it('catches credit / permission variants in the body text (e.g. 400 on API-key accounts)', () => {
    expect(isAnthropicAccountAuthFailure(400, 'your credit balance is too low')).toBe(true);
    expect(isAnthropicAccountAuthFailure(400, '{"error":{"type":"oauth_not_allowed_for_organization"}}')).toBe(true);
    expect(isAnthropicAccountAuthFailure(400, 'more_permissions_required')).toBe(true);
    expect(isAnthropicAccountAuthFailure(400, 'overloaded_error')).toBe(false);
  });
});
