/**
 * relay.run() in the proxy is a logging call. Without makeRelayRecordOnly it
 * executes the prompt against the provider (a hidden second model call on every
 * proxied request when an env API key is set). See src/relay-record-only.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RelayPlane } from '@relayplane/core';
import { makeRelayRecordOnly } from '../src/relay-record-only.js';

describe('relay.run() is record-only in the proxy', () => {
  let server: http.Server;
  let calls = 0;
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      calls++;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_mock', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 1 },
        }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']) saved[k] = process.env[k];
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test-record-only';
    // The adapter passes no baseUrl, so the Anthropic SDK falls back to this env var.
    process.env['ANTHROPIC_BASE_URL'] = `http://127.0.0.1:${port}`;
    dir = mkdtempSync(join(tmpdir(), 'rp-relay-'));
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('premise: a plain RelayPlane executes the prompt against the provider', async () => {
    const before = calls;
    const relay = new RelayPlane({ dbPath: join(dir, 'plain.db') });
    await relay.run({ prompt: 'log me', taskType: 'general', model: 'anthropic:claude-sonnet-4-6' });
    relay.close();
    expect(calls - before).toBe(1);
  });

  it('makeRelayRecordOnly: run() records the run and makes no request', async () => {
    const before = calls;
    const relay = makeRelayRecordOnly(new RelayPlane({ dbPath: join(dir, 'record.db') }));
    const result = await relay.run({ prompt: 'log me', taskType: 'general', model: 'anthropic:claude-sonnet-4-6' });
    expect(calls - before).toBe(0);
    expect(typeof result.runId).toBe('string');
    expect(result.runId.length).toBeGreaterThan(0);
    // The backfill the proxy does right after still works on the recorded row.
    expect(() => relay.patchRunTokens(result.runId, 10, 2, 0.0001)).not.toThrow();
    relay.close();
  });
});
