/**
 * Per-API-key daily spend caps (budget.perKeyCapUsd).
 *
 * Config: `budget.perKeyCapUsd` maps a key prefix to a USD cap per UTC day,
 * e.g. { "sk-ant-api03-abc": 5 }. A request is matched by the API key it sends
 * to the proxy (x-api-key, or Authorization: Bearer). When several prefixes
 * match, the longest wins. A request whose key matches no prefix is not
 * affected. The cap always blocks (429 key_budget_exceeded), whatever
 * budget.onBreach says, and it works with or without budget.enabled.
 *
 * Admission is reserve-then-reconcile like every other cap (see
 * budget-reservations.ts): check and reserve in one synchronous step, record
 * the actual cost when the request finishes, release the hold when the
 * handler settles. Spend is kept per UTC day in ~/.relayplane/key-spend.json
 * so a restart does not reset it. Full keys are never stored: only the
 * configured prefix is used as the bucket name.
 *
 * Before 1.9.72 these caps were accepted by PATCH /control/budget and shown by
 * GET /control/budget but never enforced (found by the 2026-12-24 site-claims
 * pass, PR #393).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type * as http from 'http';
import { KeyedReservationPool, fitsUnderCap, type ReleaseFn } from './budget-reservations.js';

export interface KeySpendFile {
  /** UTC day (YYYY-MM-DD) the spend below belongs to. */
  day: string;
  spend: Record<string, number>;
}

export type KeyCapCheck =
  | { blocked: false; prefix: string | null }
  | { blocked: true; prefix: string; spent: number; reserved: number; cap: number; resetsAt: string };

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function nextUtcMidnight(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

function defaultSpendPath(): string {
  const base = process.env['RELAYPLANE_HOME_OVERRIDE'] ?? os.homedir();
  return path.join(base, '.relayplane', 'key-spend.json');
}

/** The API key a client sent to the proxy, or null. Never logged or stored. */
export function requestApiKey(headers: http.IncomingHttpHeaders): string | null {
  const xKey = headers['x-api-key'];
  const x = Array.isArray(xKey) ? xKey[0] : xKey;
  if (typeof x === 'string' && x.trim() !== '') return x.trim();
  const auth = headers['authorization'];
  const a = Array.isArray(auth) ? auth[0] : auth;
  if (typeof a === 'string') {
    const m = /^Bearer\s+(.+)$/i.exec(a.trim());
    if (m && m[1]!.trim() !== '') return m[1]!.trim();
  }
  return null;
}

/** Short form of a prefix for messages: the first 12 characters. */
export function maskPrefix(prefix: string): string {
  return prefix.length > 12 ? `${prefix.slice(0, 12)}...` : prefix;
}

export class KeyCapTracker {
  private readonly reservations = new KeyedReservationPool();
  private state: KeySpendFile | null = null;

  constructor(
    private readonly getCaps: () => Record<string, number> | undefined,
    private readonly opts: { spendPath?: string; now?: () => number } = {},
  ) {}

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private spendPath(): string {
    return this.opts.spendPath ?? defaultSpendPath();
  }

  /** Valid caps only: non-empty prefix, finite positive USD. */
  caps(): Array<[string, number]> {
    const raw = this.getCaps();
    if (!raw || typeof raw !== 'object') return [];
    return Object.entries(raw).filter(([p, v]) => p.length > 0 && typeof v === 'number' && Number.isFinite(v) && v > 0);
  }

  /** Longest configured prefix the key starts with. */
  match(apiKey: string | null): { prefix: string; cap: number } | null {
    if (!apiKey) return null;
    let best: { prefix: string; cap: number } | null = null;
    for (const [prefix, cap] of this.caps()) {
      if (apiKey.startsWith(prefix) && (best === null || prefix.length > best.prefix.length)) {
        best = { prefix, cap };
      }
    }
    return best;
  }

  private load(): KeySpendFile {
    const today = utcDay(this.now());
    if (this.state && this.state.day === today) return this.state;
    let loaded: KeySpendFile = { day: today, spend: {} };
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.spendPath(), 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const obj = raw as { day?: unknown; spend?: unknown };
        if (obj.day === today && obj.spend && typeof obj.spend === 'object') {
          const spend: Record<string, number> = {};
          for (const [k, v] of Object.entries(obj.spend as Record<string, unknown>)) {
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0) spend[k] = v;
          }
          loaded = { day: today, spend };
        }
      }
    } catch {
      // missing or unreadable file: start the day at zero
    }
    this.state = loaded;
    return loaded;
  }

  private save(state: KeySpendFile): void {
    try {
      const file = this.spendPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, file);
    } catch {
      // best effort: the in-memory total still enforces until restart
    }
  }

  /** Today's recorded spend for a prefix. */
  spent(prefix: string): number {
    return this.load().spend[prefix] ?? 0;
  }

  /** Today's recorded spend for every configured prefix. */
  spendToday(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [prefix] of this.caps()) out[prefix] = Math.round(this.spent(prefix) * 1e6) / 1e6;
    return out;
  }

  /**
   * Admission. When the key matches a cap and the request fits, its estimate is
   * reserved before returning (same synchronous step), and `onReserve` receives
   * the release so the caller can tie it to the request's lifetime.
   */
  checkAndReserve(apiKey: string | null, projectedCost: number, onReserve: (release: ReleaseFn) => void): KeyCapCheck {
    const m = this.match(apiKey);
    if (!m) return { blocked: false, prefix: null };
    const spent = this.spent(m.prefix);
    const reserved = this.reservations.reserved(m.prefix);
    const estimate = Number.isFinite(projectedCost) && projectedCost > 0 ? projectedCost : 0;
    if (!fitsUnderCap(spent + reserved, estimate, m.cap)) {
      return { blocked: true, prefix: m.prefix, spent, reserved, cap: m.cap, resetsAt: nextUtcMidnight(this.now()) };
    }
    onReserve(this.reservations.reserve(m.prefix, estimate));
    return { blocked: false, prefix: m.prefix };
  }

  /** Record the actual cost of a finished request against its prefix. */
  record(prefix: string | null | undefined, costUsd: number): void {
    if (!prefix) return;
    if (!Number.isFinite(costUsd) || costUsd <= 0) return;
    const state = this.load();
    state.spend[prefix] = (state.spend[prefix] ?? 0) + costUsd;
    this.save(state);
  }
}

let singleton: KeyCapTracker | null = null;

/** The proxy-wide tracker. `getCaps` is read on every request, so config reloads and PATCHes apply at once. */
export function getKeyCapTracker(getCaps?: () => Record<string, number> | undefined): KeyCapTracker {
  if (!singleton) {
    singleton = new KeyCapTracker(getCaps ?? (() => undefined));
  }
  return singleton;
}

/** Tests only. */
export function _resetKeyCapTrackerForTests(): void {
  singleton = null;
}
