/**
 * Browser and admin guard for the local proxy.
 *
 * The proxy listens on loopback, and every web page the user visits can send
 * requests to http://127.0.0.1:<port>. Forwarders on the same machine
 * (`tailscale serve`, ngrok, a reverse proxy) also deliver other machines'
 * requests through a loopback socket, so the socket address alone proves
 * nothing. This module decides, per request:
 *
 * - CORS: admin and dashboard routes reflect only the proxy's own dashboard
 *   origin (plus RELAYPLANE_CORS_ORIGINS); model routes also accept a local
 *   dev app on a loopback origin. There is no wildcard.
 * - Web origins: a request carrying an http(s) or opaque ("null") Origin that
 *   is not allowed gets 403 on every route, so a page cannot drive the proxy
 *   (spend, kill switch, config writes) even with a CORS "simple" request.
 * - Admin routes (config, control, telemetry, runs, sessions, ...) need the
 *   local admin token: the X-RelayPlane-Admin-Token header (CLI) or the
 *   HttpOnly SameSite=Strict cookie the dashboard page sets. The cookie only
 *   counts on a loopback Host, which defeats DNS rebinding.
 * - Model routes that arrive through a forwarder or under a non-loopback Host
 *   are refused unless remote access was explicitly enabled.
 *
 * @packageDocumentation
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const ADMIN_TOKEN_HEADER = 'x-relayplane-admin-token';
export const ADMIN_TOKEN_FILE = 'admin-token';

export type RouteClass = 'public' | 'api' | 'dashboard' | 'admin';

export interface GuardInput {
  method: string;
  pathname: string;
  /** Lower-cased request headers (node's IncomingMessage.headers). */
  headers: Record<string, string | string[] | undefined>;
  /** The port the proxy listens on (its dashboard origin uses it). */
  port: number;
  adminToken: string;
  /** Exact origins allowed in addition to the proxy's own loopback origin. */
  extraOrigins: string[];
  /** Extra Host names (no port) that may load the dashboard and use the cookie. */
  allowedHosts: string[];
  /** True when the operator opted in to non-loopback access. */
  allowRemote: boolean;
}

export type GuardDecision =
  | { allow: true; corsOrigin?: string; issueCookie?: boolean; route: RouteClass }
  | { allow: false; status: number; error: string; corsOrigin?: undefined; route: RouteClass };

// ---------------------------------------------------------------------------
// Route classification
// ---------------------------------------------------------------------------

const ADMIN_EXACT = new Set(['/status', '/v1/config', '/v1/tier', '/v1/runs', '/v1/sessions', '/v1/traces', '/v1/policy-auto', '/v1/policy-nudge']);
const ADMIN_PREFIXES = [
  '/control/',
  '/api/',
  '/v1/config/',
  '/v1/stats/',
  '/v1/test/',
  '/v1/telemetry/',
  '/v1/token-pool/',
  '/v1/credential-pool/',
  '/v1/ollama/',
  '/v1/mesh/',
  '/v1/knowledge/',
  '/v1/runs/',
  '/v1/sessions/',
  '/v1/traces/',
  '/v1/memory/',
];

export function classifyRoute(_method: string, pathname: string): RouteClass {
  if (pathname === '/health' || pathname === '/healthz') return 'public';
  if (ADMIN_EXACT.has(pathname) || ADMIN_PREFIXES.some((p) => pathname.startsWith(p))) return 'admin';
  if (pathname === '/' || pathname === '/dashboard' || pathname.startsWith('/dashboard/')) return 'dashboard';
  return 'api';
}

// ---------------------------------------------------------------------------
// Origins and hosts
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(h)) return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function isAllowedOrigin(origin: string, port: number, extraOrigins: string[]): boolean {
  if (extraOrigins.includes(origin)) return true;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.origin !== origin) return false; // no paths, credentials or trailing junk
  const effectivePort = u.port || (u.protocol === 'https:' ? '443' : '80');
  return isLoopbackHostname(u.hostname) && effectivePort === String(port);
}

/** An http(s) origin on a loopback hostname, any port (a local dev app). */
function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === origin && isLoopbackHostname(u.hostname);
  } catch {
    return false;
  }
}

/** Split a Host header into its hostname (brackets kept for IPv6). */
function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end >= 0 ? h.slice(0, end + 1) : h;
  }
  const colon = h.lastIndexOf(':');
  return colon >= 0 ? h.slice(0, colon) : h;
}

function header(headers: GuardInput['headers'], name: string): string | undefined {
  const v = headers[name];
  if (Array.isArray(v)) return v[0];
  return v;
}

/** Headers a reverse proxy or `tailscale serve` adds when it forwards a request. */
const FORWARDING_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'tailscale-user-login', 'tailscale-user-name', 'tailscale-funnel-request'];

function cameThroughForwarder(headers: GuardInput['headers']): boolean {
  return FORWARDING_HEADERS.some((h) => header(headers, h) !== undefined);
}

// ---------------------------------------------------------------------------
// Token handling
// ---------------------------------------------------------------------------

export function adminCookieName(port: number): string {
  return `relayplane_admin_${port}`;
}

function cookieValue(headers: GuardInput['headers'], name: string): string | undefined {
  const raw = header(headers, 'cookie');
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function tokensMatch(presented: string | undefined, expected: string): boolean {
  if (!presented || !expected) return false;
  const a = crypto.createHash('sha256').update(presented).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

export function evaluateRequest(input: GuardInput): GuardDecision {
  const route = classifyRoute(input.method, input.pathname);
  const origin = header(input.headers, 'origin');
  const host = header(input.headers, 'host') ?? '';
  const hostname = hostnameOf(host);
  const forwarded = cameThroughForwarder(input.headers);
  const loopbackHost = isLoopbackHostname(hostname) && !forwarded;
  const hostListed = input.allowedHosts.map((h) => h.toLowerCase()).includes(hostname);

  // 1. Browser origin.
  let corsOrigin: string | undefined;
  if (origin !== undefined) {
    // Model routes also accept local dev apps (a loopback origin on any port);
    // admin and dashboard routes accept only the dashboard's own origin.
    if (isAllowedOrigin(origin, input.port, input.extraOrigins) || (route === 'api' && isLoopbackOrigin(origin))) {
      corsOrigin = origin;
    } else {
      const webLike = origin === 'null' || /^https?:/i.test(origin);
      // Non-web schemes (editor webviews, app://) may use model routes, without CORS.
      if (webLike || route === 'admin' || route === 'dashboard') {
        return { allow: false, status: 403, error: `Origin ${origin} is not allowed. Add it to RELAYPLANE_CORS_ORIGINS to allow a browser app.`, route };
      }
    }
  }

  // A CORS preflight never carries credentials; it is answered on origin alone.
  if (input.method === 'OPTIONS') return { allow: true, corsOrigin, route };
  if (route === 'public') return { allow: true, corsOrigin, route };

  // 2. Remote (forwarded or non-loopback Host) access needs an explicit opt-in.
  if (!loopbackHost && !input.allowRemote && route !== 'admin') {
    return {
      allow: false,
      status: 403,
      error: 'Remote access is disabled. This proxy only serves loopback clients; start it with --allow-remote (or RELAYPLANE_ALLOW_REMOTE=1) to serve other machines.',
      route,
    };
  }

  if (route === 'api') return { allow: true, corsOrigin, route };

  // The dashboard page hands out the admin cookie, so it is only served where
  // DNS rebinding cannot reach it: a loopback Host or an explicitly listed one.
  const cookieSafeHost = loopbackHost || hostListed;
  if (route === 'dashboard') {
    if (!cookieSafeHost) {
      return { allow: false, status: 403, error: `The dashboard is only served on localhost. Add "${hostname}" to RELAYPLANE_ALLOWED_HOSTS to serve it here.`, route };
    }
    return { allow: true, corsOrigin, issueCookie: true, route };
  }

  // 3. Admin routes: the token header, or the dashboard cookie on a safe Host.
  if (tokensMatch(header(input.headers, ADMIN_TOKEN_HEADER), input.adminToken)) {
    return { allow: true, corsOrigin, route };
  }
  if (cookieSafeHost && tokensMatch(cookieValue(input.headers, adminCookieName(input.port)), input.adminToken)) {
    return { allow: true, corsOrigin, route };
  }
  return {
    allow: false,
    status: 401,
    error: 'Admin token required. Send the X-RelayPlane-Admin-Token header (the token is in ~/.relayplane/admin-token) or open the dashboard at http://localhost.',
    route,
  };
}

/** Set-Cookie value the dashboard page sends so its same-origin fetches carry the token. */
export function adminCookieHeader(port: number, token: string): string {
  return `${adminCookieName(port)}=${token}; Path=/; HttpOnly; SameSite=Strict`;
}

// ---------------------------------------------------------------------------
// Admin token storage
// ---------------------------------------------------------------------------

export function defaultRelayplaneDir(): string {
  return path.join(process.env['RELAYPLANE_HOME_OVERRIDE'] ?? os.homedir(), '.relayplane');
}

function envToken(): string | null {
  const t = process.env['RELAYPLANE_ADMIN_TOKEN'];
  return t && t.trim().length >= 16 ? t.trim() : null;
}

/** The token a CLI or script should send, or null when none exists yet. */
export function readAdminToken(dir: string = defaultRelayplaneDir()): string | null {
  const fromEnv = envToken();
  if (fromEnv) return fromEnv;
  try {
    const t = fs.readFileSync(path.join(dir, ADMIN_TOKEN_FILE), 'utf8').trim();
    return t.length >= 16 ? t : null;
  } catch {
    return null;
  }
}

/**
 * The proxy's admin token: RELAYPLANE_ADMIN_TOKEN, else <dir>/admin-token,
 * created (mode 0600) on first start. When the proxy runs as root with HOME
 * pointing at a user's directory, the file is handed to that directory's
 * owner so the user's CLI can read it.
 */
export function loadOrCreateAdminToken(dir: string = defaultRelayplaneDir()): string {
  const existing = readAdminToken(dir);
  if (existing) return existing;
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, ADMIN_TOKEN_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, token + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const st = fs.statSync(dir);
      if (st.uid !== 0) fs.chownSync(tmp, st.uid, st.gid);
    }
  } catch {
    // Ownership is a convenience for the CLI; the token still works for the proxy.
  }
  fs.renameSync(tmp, file);
  return token;
}

/** Headers the CLI adds to every call to a local proxy admin route. */
export function adminAuthHeaders(dir?: string): Record<string, string> {
  const t = readAdminToken(dir);
  return t ? { 'X-RelayPlane-Admin-Token': t } : {};
}

/** adminAuthHeaders(), but only for a loopback proxy URL: the local token never goes to another host. */
export function adminAuthHeadersFor(url: string, dir?: string): Record<string, string> {
  try {
    const u = new URL(url);
    return isLoopbackHostname(u.hostname) ? adminAuthHeaders(dir) : {};
  } catch {
    return {};
  }
}

export function parseListEnv(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(',').map((s) => s.trim()).filter((s) => s.length > 0 && s !== '*');
}

// ---------------------------------------------------------------------------
// Config redaction
// ---------------------------------------------------------------------------

/** Key names whose values are credentials, compared with case and -/_ removed. */
const SECRET_KEY_SUFFIXES = ['apikey', 'secret', 'password', 'passwd', 'privatekey', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'bearertoken', 'sessiontoken', 'clientsecret'];
const SECRET_KEY_EXACT = new Set(['token', 'key', 'auth', 'authorization', 'cookie', 'bearer', 'credentials', 'headers', 'oauthtoken']);

function isSecretKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[-_\s]/g, '');
  if (SECRET_KEY_EXACT.has(k)) return true;
  return SECRET_KEY_SUFFIXES.some((s) => k.endsWith(s));
}

/** Values that look like a credential whatever key they sit under. */
const SECRET_VALUE = /^(sk-|sk_(live|test)|rk_(live|test)|pk_live|xai-|gsk_|ghp_|gho_|ghs_|github_pat_|glpat-|AIza|whsec_|rp_live|rp_test|Bearer\s|eyJ[A-Za-z0-9_-]{8,}\.)/;

/**
 * A copy of the proxy config that is safe to hand to a client: every
 * credential-shaped key and every credential-looking string is removed.
 */
export function redactConfigForClient(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((v) => !(typeof v === 'string' && SECRET_VALUE.test(v))).map((v) => redactConfigForClient(v));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(k)) continue;
      if (typeof v === 'string' && SECRET_VALUE.test(v)) continue;
      out[k] = redactConfigForClient(v);
    }
    return out;
  }
  return value;
}
