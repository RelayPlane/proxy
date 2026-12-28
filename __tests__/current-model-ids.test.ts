/**
 * Every model ID the proxy can SEND a request to (alias targets, tier defaults,
 * cascade, downgrade and tier-fallback targets, policy suggestions) must be on
 * the allowlist below. A vendor shutting a model down means removing it here,
 * which turns this test red for every map that still points at it.
 *
 * Map keys are not checked: they are what a caller sends us, and old names
 * must keep resolving.
 *
 * Checked 2026-12-28:
 *   https://aistudio.google.com/docs/deprecations
 *   https://aistudio.google.com/docs/models
 *   https://aistudio.google.com/docs/pricing
 *   https://platform.claude.com/docs/en/about-claude/model-deprecations
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MODEL_MAPPING, PROVIDER_COMPLEXITY_TIERS, SMART_ALIASES, buildSmartAliases } from '../src/standalone-proxy.js';
import { BUILT_IN_MODEL_MAPPING } from '../src/cross-provider-cascade.js';
import { DEFAULT_DOWNGRADE_MAPPING } from '../src/downgrade.js';
import { DEFAULT_TIER_FALLBACK_MAP } from '../src/model-tier-fallback.js';

const CURRENT_GEMINI = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.1-pro-preview',
  'gemini-3-flash-preview',
  'gemini-2.5-flash-lite',
];

const CURRENT_CLAUDE = [
  'claude-fable-5-1',
  'claude-mythos-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
];

/**
 * NOT verified as current. These targets predate this test and are outside the
 * Gemini shutdown fix. Several OpenAI ids are deprecated or past their shutdown
 * date (https://developers.openai.com/api/docs/deprecations); xAI and DeepSeek
 * ids are unchecked. Shrink this list, never grow it.
 */
const NOT_YET_MIGRATED = [
  'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano',
  'gpt-5.5', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-pro', 'gpt-5.3-chat', 'gpt-5.2', 'gpt-5.1', 'gpt-5-mini', 'gpt-5-nano',
  'o1', 'o3', 'o3-pro', 'o3-mini', 'o4-mini',
  'grok-4.20-beta', 'grok-4', 'grok-4-fast', 'grok-4.1-fast', 'grok-3', 'grok-3-mini',
  'deepseek-chat', 'deepseek-reasoner',
  'llama-3.1-8b-instant', 'llama-3.3-70b',
];

const ALLOWED = new Set([...CURRENT_GEMINI, ...CURRENT_CLAUDE, ...NOT_YET_MIGRATED]);

/** Drop a vendor prefix and normalise OpenRouter's dotted Claude ids (claude-opus-5.5). */
function bare(id: string): string {
  const name = id.slice(id.lastIndexOf('/') + 1);
  return name.startsWith('claude-') ? name.replace(/\./g, '-') : name;
}

function notAllowed(targets: Array<[string, string]>): string[] {
  return targets.filter(([, id]) => !ALLOWED.has(bare(id))).map(([where, id]) => `${where} -> ${id}`);
}

const aliasTargets = (name: string, map: Record<string, { model: string }>): Array<[string, string]> =>
  Object.entries(map).map(([key, value]) => [`${name}.${key}`, value.model]);

describe('model IDs the proxy routes to are current', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('MODEL_MAPPING targets', () => {
    expect(notAllowed(aliasTargets('MODEL_MAPPING', MODEL_MAPPING))).toEqual([]);
  });

  it('smart aliases for every credential setup', () => {
    const targets = aliasTargets('SMART_ALIASES', SMART_ALIASES);
    for (const present of ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'NONE']) {
      for (const key of ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY']) {
        vi.stubEnv(key, key === present ? 'test' : '');
      }
      targets.push(...aliasTargets(`buildSmartAliases(${present})`, buildSmartAliases().aliases));
    }
    expect(notAllowed(targets)).toEqual([]);
  });

  it('complexity tier defaults', () => {
    const targets = Object.entries(PROVIDER_COMPLEXITY_TIERS).flatMap(([provider, tiers]) =>
      aliasTargets(`TIERS.${provider}`, { ...tiers }));
    expect(notAllowed(targets)).toEqual([]);
  });

  it('cross-provider cascade targets', () => {
    const targets = Object.entries(BUILT_IN_MODEL_MAPPING).flatMap(([from, tos]) =>
      Object.entries(tos).flatMap(([to, models]) =>
        Object.entries(models).map(([key, id]): [string, string] => [`cascade.${from}.${to}.${key}`, id])));
    expect(notAllowed(targets)).toEqual([]);
  });

  it('downgrade and tier-fallback targets', () => {
    expect(notAllowed([
      ...Object.entries(DEFAULT_DOWNGRADE_MAPPING).map(([k, v]): [string, string] => [`downgrade.${k}`, v]),
      ...Object.entries(DEFAULT_TIER_FALLBACK_MAP).map(([k, v]): [string, string] => [`tierFallback.${k}`, v]),
    ])).toEqual([]);
  });

  it('policy suggestion candidates', () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'policy-suggestions.ts'), 'utf8');
    const ids = [...source.matchAll(/'(?:anthropic|openai|google|groq)\/([a-z0-9.-]+)'/g)].map((m) => m[0].slice(1, -1));
    expect(ids.length).toBeGreaterThan(5);
    expect(notAllowed(ids.map((id): [string, string] => ['policy-suggestions', id]))).toEqual([]);
  });
});
