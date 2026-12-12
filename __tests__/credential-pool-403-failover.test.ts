/**
 * Regression: a credential that returns HTTP 403 (OAuth org-disabled,
 * subscription not renewed / no credit, insufficient permissions) must be
 * cooled down just like a 401, so selectCredential skips it and the caller
 * fails over to a healthy account. Before 2026-11-02, recordFailure accepted
 * only 401|429 and a dead 403 account was selected on every request.
 */
import { describe, it, expect } from 'vitest';
import { createCredentialPool } from '../src/credential-pool.js';
import type { CredentialPoolConfig } from '../src/credential-pool.js';

const TENANT = 'tenant-local';

const twoAccounts: CredentialPoolConfig = {
  credentialPool: [
    { id: 'dead', tenantId: TENANT, source: 'api-key', envVar: 'X_DEAD', weight: 1, maxConcurrent: 5 },
    { id: 'live', tenantId: TENANT, source: 'api-key', envVar: 'X_LIVE', weight: 1, maxConcurrent: 5 },
  ],
};

describe('CredentialPool - 403 account-level failure', () => {
  it('cools the 403 account so the next selection returns the healthy one', () => {
    const pool = createCredentialPool(twoAccounts);
    // "dead" is first in order, so it is selected first.
    expect(pool.selectCredential(TENANT)?.id).toBe('dead');
    // A 403 from upstream cools it.
    pool.recordFailure('dead', 403);
    // Next selection skips the cooled account and lands on the live one.
    expect(pool.selectCredential(TENANT)?.id).toBe('live');
  });

  it('reports the 403-cooled account as in_cooldown in health', () => {
    const pool = createCredentialPool(twoAccounts);
    pool.recordFailure('dead', 403);
    const health = pool.getHealth();
    expect(health.find((h) => h.id === 'dead')?.in_cooldown).toBe(true);
    expect(health.find((h) => h.id === 'live')?.in_cooldown).toBe(false);
  });
});
