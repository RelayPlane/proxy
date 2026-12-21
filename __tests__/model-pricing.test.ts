/**
 * Guards the single source of truth for model prices.
 *
 * The doc comment at the top of src/model-pricing.ts carries markdown
 * tables of verified prices. This test parses those tables and fails if
 * any exported constant disagrees with its row, or if a constant has no
 * row. It also checks that the derived tables (telemetry.ts,
 * policy-analyzer.ts) actually consume the source.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ANTHROPIC_MODEL_PRICING,
  ANTHROPIC_MODEL_ALIASES,
  OPENAI_MODEL_PRICING,
  anthropicPricingRows,
  lookupVerifiedPrice,
  PRICING_VERIFIED_ON,
} from '../src/model-pricing.js';
import { MODEL_PRICING, estimateCost } from '../src/telemetry.js';
import { MODEL_COST_PER_1M } from '../src/policy-analyzer.js';
import { estimateChatRequest, inferProvider } from '../src/estimate.js';

const SOURCE = fs.readFileSync(path.join(__dirname, '../src/model-pricing.ts'), 'utf-8');

/** Parse `| model | input | output | status |` rows out of the doc comment. */
function parseDocTable(): Map<string, { input: number; output: number; status: string }> {
  const rows = new Map<string, { input: number; output: number; status: string }>();
  const rowRe = /^\s*\*\s*\|\s*([a-z0-9][a-z0-9.\-/]*)\s*\|\s*([0-9.]+)\s*\|\s*([0-9.]+)\s*\|\s*([a-z]+)\s*\|/;
  for (const line of SOURCE.split('\n')) {
    const m = rowRe.exec(line);
    if (m) rows.set(m[1]!, { input: Number(m[2]), output: Number(m[3]), status: m[4]! });
  }
  return rows;
}

describe('model-pricing doc table is the source of truth', () => {
  const doc = parseDocTable();

  it('parses a non-trivial table', () => {
    expect(doc.size).toBeGreaterThanOrEqual(15);
    expect(doc.has('claude-sonnet-5')).toBe(true);
    expect(doc.has('claude-sonnet-5-5')).toBe(true);
  });

  it('every Anthropic constant matches its doc row', () => {
    for (const [id, price] of Object.entries(ANTHROPIC_MODEL_PRICING)) {
      const row = doc.get(id);
      expect(row, `no doc row for ${id}`).toBeDefined();
      expect(price.input, `${id} input`).toBe(row!.input);
      expect(price.output, `${id} output`).toBe(row!.output);
    }
  });

  it('every OpenAI constant matches its doc row', () => {
    for (const [id, price] of Object.entries(OPENAI_MODEL_PRICING)) {
      const row = doc.get(id);
      expect(row, `no doc row for ${id}`).toBeDefined();
      expect(price.input, `${id} input`).toBe(row!.input);
      expect(price.output, `${id} output`).toBe(row!.output);
    }
  });

  it('every doc row has a constant (no orphan rows)', () => {
    for (const id of doc.keys()) {
      const present = id in ANTHROPIC_MODEL_PRICING || id in OPENAI_MODEL_PRICING;
      expect(present, `doc row ${id} has no constant`).toBe(true);
    }
  });

  it('every alias targets a canonical row', () => {
    for (const [alias, target] of Object.entries(ANTHROPIC_MODEL_ALIASES)) {
      expect(ANTHROPIC_MODEL_PRICING[target], `${alias} -> ${target}`).toBeDefined();
    }
  });

  it('carries a verification date and source', () => {
    expect(PRICING_VERIFIED_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(SOURCE).toContain('platform.claude.com/docs/en/about-claude/pricing');
  });
});

describe('verified prices (2026-09-04 audit)', () => {
  it('Sonnet 5 is $2/$10, not the pre-August $3/$15', () => {
    expect(ANTHROPIC_MODEL_PRICING['claude-sonnet-5']).toMatchObject({ input: 2, output: 10 });
    // Sonnet 5.5 (2026-09-28) lists at the same $2/$10.
    expect(ANTHROPIC_MODEL_PRICING['claude-sonnet-5-5']).toMatchObject({ input: 2, output: 10 });
  });

  it('current tier defaults are all priced', () => {
    for (const id of ['claude-haiku-4-5', 'claude-sonnet-5', 'claude-sonnet-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-fable-5-1']) {
      expect(lookupVerifiedPrice(id), id).toBeDefined();
    }
  });

  it('Opus 4.5 through 5 are all $5/$25', () => {
    for (const id of ['claude-opus-4-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5']) {
      expect(ANTHROPIC_MODEL_PRICING[id]).toMatchObject({ input: 5, output: 25 });
    }
  });

  it('Opus 5.5 is $4/$20, a price cut from Opus 5, not the same $5/$25 rate', () => {
    expect(ANTHROPIC_MODEL_PRICING['claude-opus-5-5']).toMatchObject({ input: 4, output: 20 });
    expect(lookupVerifiedPrice('claude-opus-5-5')).toMatchObject({ input: 4, output: 20 });
    expect(lookupVerifiedPrice('claude-opus-5.5')).toMatchObject({ input: 4, output: 20 });
    expect(lookupVerifiedPrice('anthropic/claude-opus-5-5')).toMatchObject({ input: 4, output: 20 });
  });

  it('models that do not exist or cannot be verified are excluded', () => {
    expect(lookupVerifiedPrice('claude-haiku-4-6')).toBeUndefined();
    expect(lookupVerifiedPrice('claude-3-7-sonnet')).toBeUndefined();
    expect(lookupVerifiedPrice('claude-3-opus')).toBeUndefined();
  });

  it('resolves provider-prefixed and dotted ids', () => {
    expect(lookupVerifiedPrice('anthropic/claude-sonnet-5')).toMatchObject({ input: 2, output: 10 });
    expect(lookupVerifiedPrice('anthropic/claude-sonnet-5.5')).toMatchObject({ input: 2, output: 10 });
    expect(lookupVerifiedPrice('claude-opus-4.8')).toMatchObject({ input: 5, output: 25 });
  });
});

describe('derived tables consume the source', () => {
  it('telemetry MODEL_PRICING carries every Anthropic row and alias', () => {
    for (const [id, price] of Object.entries(anthropicPricingRows())) {
      expect(MODEL_PRICING[id], id).toMatchObject({ input: price.input, output: price.output });
    }
    expect(MODEL_PRICING['claude-haiku-4-6']).toBeUndefined();
  });

  it('telemetry MODEL_PRICING carries the verified OpenAI rows', () => {
    expect(MODEL_PRICING['gpt-5.5']).toMatchObject({ input: 5, output: 30 });
    expect(MODEL_PRICING['gpt-5.4']).toMatchObject({ input: 2.5, output: 15 });
  });

  it('policy-analyzer MODEL_COST_PER_1M uses provider-prefixed Anthropic rows', () => {
    for (const [id, price] of Object.entries(anthropicPricingRows('anthropic/'))) {
      expect(MODEL_COST_PER_1M[id], id).toMatchObject({ input: price.input, output: price.output });
    }
    expect(MODEL_COST_PER_1M['anthropic/claude-haiku-4']).toBeUndefined();
  });

  it('estimateCost prices 1M Sonnet 5 tokens at $2 in / $10 out', () => {
    expect(estimateCost('claude-sonnet-5', 1_000_000, 0)).toBeCloseTo(2, 6);
    expect(estimateCost('claude-sonnet-5', 0, 1_000_000)).toBeCloseTo(10, 6);
  });

  it('estimateCost applies the 0.025x cache-read rate on Fable 5.1', () => {
    // 1M cache-read tokens, nothing else: $10 * 0.025 = $0.25
    expect(estimateCost('claude-fable-5-1', 1_000_000, 0, 0, 1_000_000)).toBeCloseTo(0.25, 6);
    // Opus 5 keeps the standard 0.1x: $5 * 0.1 = $0.50
    expect(estimateCost('claude-opus-5', 1_000_000, 0, 0, 1_000_000)).toBeCloseTo(0.5, 6);
  });
});

describe('catalog-backed estimates', () => {
  it('uses the Gemini prompt tier when the local table has no model entry', () => {
    const model = 'gemini-3.1-pro-preview';
    const quote = estimateChatRequest({
      model,
      messages: [{ role: 'user', content: 'x'.repeat((250_000 - 4) * 4) }],
      max_tokens: 2_000,
    });
    expect(quote.input_tokens).toBe(250_000);
    expect(quote.provider).toBe('google');
    expect(quote.estimated_cost_usd).toBeCloseTo(1.036, 8); // $4/$18 per million
    expect(estimateCost(model, 200_000, 2_000)).toBeCloseTo(0.424, 8);
    expect(estimateCost(model, 200_001, 2_000)).toBeCloseTo(0.836004, 8);
  });

  it('prices the seller explicitly and never guesses an unknown reseller', () => {
    const model = 'openai/gpt-oss-120b';
    expect(inferProvider('groq/' + model)).toBe('groq');
    expect(estimateCost('groq/' + model, 1_000_000, 0)).toBeCloseTo(0.15, 8);
    expect(estimateCost('openrouter/' + model, 1_000_000, 0)).toBeCloseTo(0.037, 8);
    expect(estimateCost('other/gpt-4o', 1_000_000, 0)).toBe(MODEL_PRICING.default.input);
  });

  it('counts cache tokens once and includes them in the long-context threshold', () => {
    // 150k regular at $4, 100k cached at $0.40, 2k output at $18.
    expect(estimateCost('gemini-3.1-pro-preview', 250_000, 2_000, 0, 100_000)).toBeCloseTo(0.676, 8);
    // 600k regular at $4, 100k writes at $5, 300k reads at $0.20.
    expect(estimateCost('claude-opus-5-5', 1_000_000, 0, 100_000, 300_000)).toBeCloseTo(2.96, 8);
  });

  it('keeps existing pricing when a cache-write rate or model is missing', () => {
    expect(estimateCost('gpt-4o', 1_000_000, 0, 1_000_000)).toBeCloseTo(2.5 * 1.25, 8);
    expect(estimateCost('gpt-4-turbo', 1_000_000, 0)).toBe(MODEL_PRICING['gpt-4-turbo'].input);
    expect(estimateCost('custom-llm', 1_000_000, 1_000_000)).toBe(4);
  });

  it('respects explicit per-model overrides including zero rates', () => {
    const original = MODEL_PRICING['gpt-4o'];
    try {
      MODEL_PRICING['gpt-4o'] = { input: 0, output: 0 };
      expect(estimateCost('gpt-4o', 1_000_000, 1_000_000)).toBe(0);
    } finally {
      MODEL_PRICING['gpt-4o'] = original;
    }
  });
});
