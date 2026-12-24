/**
 * `--offline` promise (CLI help: "Block every request the proxy makes on its own").
 *
 * Before 1.9.72 the flag only stopped usage telemetry and the CLI's startup
 * update check. The install ping (relayplane.com/api/v1/ping), the lifecycle
 * events (api.relayplane.com/v1/telemetry/anonymous), the dashboard version
 * check (api.relayplane.com/v1/check, registry.npmjs.org) and mesh sync still
 * went out. Found by the 2026-12-24 site-claims pass (PR #393).
 *
 * The test spawns the BUILT proxy outside CI mode (pings are skipped in CI, so
 * a CI-mode run would pass vacuously) with a preloaded sniffer that records and
 * blocks every attempt to reach a non-loopback host. It then drives every
 * trigger: startup, a proxied request (activation event), the dashboard version
 * badge (dashboard ping + version check) and a forced mesh sync.
 * The control run without --offline proves the sniffer sees those requests.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  spawnProxy,
  startMockAnthropicUpstream,
  makeHome,
  request,
  messagesBody,
  passthroughAnthropicConfig,
  type SpawnedProxy,
  type MockAnthropicUpstream,
} from './helpers/p0-harness.js';
import { CI_ENV_MARKERS } from '../src/config.js';

const SNIFFER = join(__dirname, 'helpers', 'outbound-sniffer.cjs');

interface Attempt { via: string; host: string; url?: string }

function readAttempts(path: string): Attempt[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Attempt);
}

/** A fresh install as a real user has it: lifecycle pings on (the default), mesh contributing. */
const userConfig: Record<string, unknown> = {
  ...passthroughAnthropicConfig,
  lifecycle_enabled: true,
  first_run_complete: true,
  mesh: { enabled: true, endpoint: 'https://mesh.sniffer.invalid', sync_interval_ms: 60000, contribute: true },
};

/** Not CI (every marker blanked) and no endpoint overrides, so the real defaults apply. */
function notCiEnv(sniffLog: string): Record<string, string> {
  const env: Record<string, string> = {
    NODE_OPTIONS: `--require ${SNIFFER}`,
    RP_SNIFF_LOG: sniffLog,
    RELAYPLANE_PING_URL: '',
    RELAYPLANE_API_URL: '',
    RELAYPLANE_NO_UPDATE_CHECK: '',
    RELAYPLANE_OFFLINE: '',
  };
  for (const k of CI_ENV_MARKERS) env[k] = '';
  return env;
}

async function driveEveryTrigger(proxy: SpawnedProxy): Promise<void> {
  const r = await request(proxy.port, '/v1/messages', {
    body: messagesBody('offline check'),
    headers: { 'x-api-key': 'sk-ant-dummy' },
  });
  expect(r.status, r.text).toBe(200);
  await request(proxy.port, '/v1/version-status');
  await request(proxy.port, '/v1/mesh/sync', { method: 'POST', body: {} });
  // Pings and lifecycle events are fire-and-forget (setImmediate, 2.5 to 5 s timeouts
  // that the sniffer short-circuits), so give them a moment to be attempted.
  await new Promise((r) => setTimeout(r, 1500));
}

describe('--offline blocks every request the proxy makes on its own', () => {
  let upstream: MockAnthropicUpstream | undefined;
  let proxy: SpawnedProxy | undefined;
  let scratch: string | undefined;

  afterEach(async () => {
    await proxy?.stop();
    await upstream?.close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    proxy = undefined; upstream = undefined; scratch = undefined;
  });

  it('control: without --offline the sniffer sees the install ping, lifecycle event and version check', async () => {
    scratch = mkdtempSync(join(tmpdir(), 'rp-sniff-'));
    const sniffLog = join(scratch, 'attempts.jsonl');
    upstream = await startMockAnthropicUpstream();
    const { home } = makeHome(userConfig);
    proxy = await spawnProxy({ home, offline: false, anthropicBaseUrl: upstream.url, env: notCiEnv(sniffLog) });
    await driveEveryTrigger(proxy);

    const hosts = new Set(readAttempts(sniffLog).map((a) => a.host));
    expect(hosts.has('relayplane.com'), JSON.stringify([...hosts])).toBe(true);
    expect(hosts.has('api.relayplane.com'), JSON.stringify([...hosts])).toBe(true);
    expect(hosts.has('mesh.sniffer.invalid'), JSON.stringify([...hosts])).toBe(true);
    // The proxied request reached the provider once (the loopback mock) and the
    // proxy made no second model call of its own (relay.run is record-only).
    expect(upstream.calls.length).toBe(1);
    expect(hosts.has('api.anthropic.com'), JSON.stringify([...hosts])).toBe(false);
  }, 30_000);

  it('with --offline no outbound request is attempted, and the LLM call still works', async () => {
    scratch = mkdtempSync(join(tmpdir(), 'rp-sniff-'));
    const sniffLog = join(scratch, 'attempts.jsonl');
    upstream = await startMockAnthropicUpstream();
    const { home } = makeHome(userConfig);
    proxy = await spawnProxy({ home, offline: true, anthropicBaseUrl: upstream.url, env: notCiEnv(sniffLog) });
    await driveEveryTrigger(proxy);

    expect(readAttempts(sniffLog)).toEqual([]);
    expect(upstream.calls.length).toBe(1);
    expect(proxy.output()).toMatch(/Offline/);
  }, 30_000);

  it('RELAYPLANE_OFFLINE=1 does the same without the flag (for service files)', async () => {
    scratch = mkdtempSync(join(tmpdir(), 'rp-sniff-'));
    const sniffLog = join(scratch, 'attempts.jsonl');
    upstream = await startMockAnthropicUpstream();
    const { home } = makeHome(userConfig);
    proxy = await spawnProxy({
      home,
      offline: false,
      anthropicBaseUrl: upstream.url,
      env: { ...notCiEnv(sniffLog), RELAYPLANE_OFFLINE: '1' },
    });
    await driveEveryTrigger(proxy);

    expect(readAttempts(sniffLog)).toEqual([]);
  }, 30_000);
});
