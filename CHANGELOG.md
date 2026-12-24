# Changelog

## Unreleased (honesty fixes, 2026-12-24)

RelayPlane is now in maintenance mode: free and open source, maintained for security and
correctness fixes, no paid plans.

### Removed

- **Settings the proxy never enforced are refused instead of saved.** `PATCH /control/budget`
  now answers `400 not_supported` (with the field names and nothing changed) for
  `perSessionCapUsd`, `perDayCapUsd`, `ladder`, `runawayRetries`, `runawayWindowSec` and
  `alerting`. `GET /control/budget` no longer reports them or a hard-coded
  `alerts_fired_last_7d: 0`; it shows `session_cap_usd` (the per-session cap that is
  enforced) instead. `relayplane budget status` no longer prints a per-request cap the
  proxy never checked.

### Fixed

- **No hidden second model call.** After every proxied request the proxy called
  `relay.run()` to log the run. `@relayplane/core` executes the prompt when it finds an
  adapter, and it always finds one on a normal install, so every request with a provider
  key in the environment sent the first 500 characters of the prompt to the provider a
  second time, at your cost. `relay.run()` is now record-only.
- **`--offline` blocks every request the proxy makes on its own**, as the help says: the
  install ping, lifecycle events, the dashboard version check and mesh sync, as well as
  the startup update check and usage telemetry it already skipped. `RELAYPLANE_OFFLINE=1`
  does the same for service files. Calls to your model providers and alert webhooks you
  set still go out.
- **Per-API-key caps are enforced.** `budget.perKeyCapUsd` (key prefix to USD per UTC
  day) was accepted by `PATCH /control/budget` and shown by `GET /control/budget` but never
  refused a request. The request that would cross a key's cap now gets
  `429 key_budget_exceeded`; spend is kept by prefix in `~/.relayplane/key-spend.json` and
  shown on `GET /control/budget` (`per_key_spend_today`).
- **`relayplane cap set` adds no caps you did not ask for.** Turning on the budget used to
  bring in a $10 hourly cap and a $1.00 cap per Claude Code session without saying so. It
  now writes `hourlyUsd` equal to the daily cap and `sessionCapUsd: null` (no per-session
  cap) unless you already set your own, and `cap set` / `cap status` print every limit in
  force. `sessionCapUsd: null` is new and means no per-session cap.

## Unreleased (security)

### Security

- **GET /v1/config no longer returns provider API keys.** The proxy used to send
  `~/.relayplane/config.json` verbatim, keys included, with no auth and
  `Access-Control-Allow-Origin: *`, so a script on any web page could read the key from
  `http://127.0.0.1:4100/v1/config`. The route now returns a copy with every
  credential-shaped field and credential-looking value removed, and needs the admin token.
- **Admin routes need a local admin token.** Config, control (`/control/*`), telemetry,
  runs, sessions, traces, memory, agent, credential-pool, token-pool, mesh, policy and
  stats routes now answer 401 without it. The proxy creates the token on first start at
  `~/.relayplane/admin-token` (mode 0600) or takes `RELAYPLANE_ADMIN_TOKEN`. The
  `relayplane` CLI sends it automatically (`X-RelayPlane-Admin-Token`), and the dashboard
  gets it as an HttpOnly, SameSite=Strict cookie when you open it on localhost. Scripts
  that call admin routes directly must send the header.
- **No more wildcard CORS.** Admin and dashboard routes reflect only the dashboard's own
  origin (`http://localhost:<port>`). Model routes also accept local dev apps on a loopback
  origin. Any other web origin, and the opaque `null` origin, gets 403 on every route, so a
  page cannot trip the kill switch, change config or spend through the proxy. Add exact
  origins with `RELAYPLANE_CORS_ORIGINS` (comma-separated).
- **Forwarded requests are refused unless you opt in.** The proxy already binds 127.0.0.1,
  but a forwarder such as `tailscale serve` or a reverse proxy delivers other machines'
  requests through a loopback socket. Requests with a non-loopback Host or forwarding
  headers (`X-Forwarded-For`, `Forwarded`, `Tailscale-User-*`) now get 403 on model and
  dashboard routes unless the proxy runs with `--allow-remote` (or
  `RELAYPLANE_ALLOW_REMOTE=1`, or binds a non-loopback `--host`). Admin routes still need
  the token. The dashboard is served only on a loopback Host or one listed in
  `RELAYPLANE_ALLOWED_HOSTS`, which blocks DNS rebinding.
- The library `ProxyServer` and `SSEWriter` no longer send `Access-Control-Allow-Origin: *`.

## v1.9.70 (2026-10-01)

### Fixed

- **Caps now hold under concurrency.** Admission was check-then-act: it read the spend
  recorded so far, forwarded the request, and only recorded the cost when the response
  came back, so every request in a burst passed the same check. The third-party
  [per-run-budget-benchmark](https://github.com/domondi1/per-run-budget-benchmark)
  (burst30, 2026-09-30) measured 1.9.69 letting 30 of 30 concurrent calls through a
  per-run cap worth 10 calls; sequential calls were already capped correctly.
  Admission now reserves the request's estimated cost in the same synchronous step as
  the check, so concurrent requests see each other's in-flight spend. The reservation is
  replaced by the actual cost when the response is recorded, and released on upstream
  failure, client disconnect, stream end or any early return; a 15 minute expiry backstops
  any hold that outlives its request. This covers every cap on the admission path: the
  per-run cap (`X-RelayPlane-Run-Cap-Usd`, `--cap`, `defaultRunCapUsd`), the daily and
  hourly budget (`budget.dailyUsd`, `budget.hourlyUsd`), the daily cap
  (`budget.dailyCapUSD`, `relayplane cap set`) and the Claude Code per-session cap
  (`budget.sessionCapUsd`), on both `/v1/messages` and `/v1/chat/completions`, streaming
  and not. Benchmark after the fix: burst30 10 (+0), seq15 10, stream burst30 10 (+0),
  stream seq15 10.
- **Projected cost now includes output.** The admission estimate is prompt tokens at the
  input price plus the request's `max_tokens` (or `max_completion_tokens`,
  `max_output_tokens`, `generationConfig.maxOutputTokens`; 1024 when unstated; capped at
  4096) at the output price. The old input-only estimate was a few percent of a typical
  call, which is why a burst could reserve its way far past a cap. Very small caps now
  block a request whose worst-case output would not fit.

## 1.10.0 (unreleased)

Run attribution: tag work at dispatch time, and the proxy rolls cost up by run, agent
and thread. All figures are notional list price for the traffic, never an invoice.

### Features

- **Attribution ledger**: `~/.relayplane/runs.db` records every request against a run, an
  agent and a thread, written once per request by trace id. Configured under the new
  `attribution` block in `~/.relayplane/config.json`, hot-reloaded.
- **Header contract**: `X-RelayPlane-Run`, `-Agent`, `-Parent-Run`, `-Run-Label`, `-Tags`,
  `-Attempt`, `-Run-Cap-Usd` and `-Run-End` on requests; `X-RelayPlane-Run-Id`,
  `-Run-Source`, `-Run-Cost-Usd` and `-Run-Band` on every proxied response, streaming and
  not. All of them are listed in the CORS allow and expose lists.
- **Inference**: untagged traffic still groups. Claude Code sessions become
  `cc-<session>` runs with no setup; everything else falls back to a client fingerprint
  plus an idle gap.
- **`/v1/runs` API** (localhost only): list, active, detail, requests, bands, alerts,
  export, open, update and end.
- **`relayplane run`**: wraps any command as one attributed run, with zero code changes,
  and prints the rollup on exit. **`relayplane runs`**: `list`, `show`, `export`, `band`
  and `alerts`.
- **Dashboard Runs tab**: run table, run detail with the agent split, model mix, retries,
  band position and per-run alerts.
- **Per-run caps**: `--cap`, `X-RelayPlane-Run-Cap-Usd`, `POST /v1/runs/<id> {cap_usd}` or
  `attribution.defaultRunCapUsd`. Blocks the request that would cross the cap with 429
  `run_budget_exceeded`, or warns instead when `runCapAction` is `warn`. Every block lands
  in the existing kill history.
- **Expected-cost bands** per label and cache state, with an observed p25 to p75
  suggestion after five completed runs and `relayplane runs band <label> --apply`.
- **429 wave detection**: five 429 or 529 responses inside 60 seconds on one run raises
  `run.rate_limit_wave`, at most once every five minutes per run.
- **Model drift**: within a run when the served model differs from the requested one, and
  across runs when an agent's dominant model changes between windows.
- **Export**: CSV, JSON and JSONL, one row per request, 26 columns. Prompt and response
  text only when `include_content` is explicitly set.
- **Lifecycle events**: `run.first_attributed`, `run.milestone_10` and
  `run.milestone_100` join the existing anonymous pings. They carry no run ids, no
  labels, no agent names and no costs, and only header-tagged runs count. Off with
  `relayplane lifecycle off`.

### Fixes

- **Positional cost accounting under concurrent fan-out**: request costs are now keyed by
  trace id rather than by arrival position, so parallel sub-agents no longer attribute
  each other's spend.
- **`/v1/telemetry/runs?session_id=`**: the filter is now applied instead of ignored.

### Note

This file was stale from 1.9.0 onward. Backfilling the 1.9.x entries is a separate chore
and is not attempted here.

## v1.9.0 (2026-04-02)

### Features

**Multi-account token pooling** (`packages/proxy`): transparently pool multiple Anthropic API keys / Claude Max OAT tokens and select the best available one per request.

- **Auto-detect incoming tokens**: tokens sent by Claude Code, Cursor, or any client via `Authorization: Bearer` are registered in the pool automatically (priority 10). Zero config change required for single-account users.
- **Explicit config accounts**: add additional tokens under `providers.anthropic.accounts[]` in `~/.relayplane/config.json` (priority 0 by default = tried first). Perfect for users with 2+ Claude Max subscriptions.
- **Smart selection**: pool skips rate-limited tokens and proactively throttles at 90% of the known upstream RPM limit. Ties broken by fewest requests this minute.
- **Transparent 429 retry**: if the selected token receives a 429, the proxy immediately retries with the next available token. Accurate `retry-after` is returned to the client only when all tokens are exhausted.
- **Learn from headers**: `anthropic-ratelimit-requests-limit`, `anthropic-ratelimit-requests-remaining`, and `retry-after` headers are observed on every response to keep per-token rate-limit state fresh.
- **Status endpoint**: `GET /v1/token-pool/status` returns per-account label, priority, requests-this-minute, known RPM limit, and rate-limit expiry.
- **Dashboard widget**: new "Token Pool" collapsible section in the embedded dashboard shows live per-token status and a utilisation bar.

### Config example

```json
{
  "providers": {
    "anthropic": {
      "accounts": [
        { "label": "newmax", "apiKey": "sk-ant-oat01-...", "priority": 0 },
        { "label": "default", "apiKey": "sk-ant-oat01-...", "priority": 1 }
      ]
    }
  }
}
```

Backward compatible: single-token users (env var `ANTHROPIC_API_KEY` or incoming auth passthrough) see no behaviour change.

---

## v1.8.40 and earlier

See git log for prior release notes.
