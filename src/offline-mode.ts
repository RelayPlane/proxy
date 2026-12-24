/**
 * Offline mode: `relayplane start --offline` or RELAYPLANE_OFFLINE=1.
 *
 * Blocks every request the proxy makes on its own: the install ping, the
 * lifecycle events, the update checks (CLI startup and the dashboard version
 * badge), usage telemetry upload, mesh sync and swarm sync. Requests you
 * configured still go out: your model providers, alert webhooks you set, and
 * add-ons you enabled with your own key.
 *
 * Every self-initiated network call checks isOfflineMode() first.
 * __tests__/offline-no-outbound.test.ts spawns the built proxy with an outbound
 * sniffer and fails if any of them is attempted with the flag on.
 *
 * @packageDocumentation
 */

let offlineFlag = false;

/** Set by the CLI when it sees --offline. */
export function setOfflineMode(enabled: boolean): void {
  offlineFlag = enabled;
}

function envSaysOffline(env: NodeJS.ProcessEnv): boolean {
  const v = env['RELAYPLANE_OFFLINE'];
  if (v === undefined) return false;
  const lower = v.trim().toLowerCase();
  return lower !== '' && lower !== '0' && lower !== 'false' && lower !== 'no' && lower !== 'off';
}

/** True when --offline was passed or RELAYPLANE_OFFLINE is set to a truthy value. */
export function isOfflineMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return offlineFlag || envSaysOffline(env);
}
