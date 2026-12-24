/**
 * The proxy calls relay.run() after every proxied request only to log the run
 * into the local RelayPlane store (then backfills tokens with patchRunTokens).
 *
 * @relayplane/core's run() lazy-loads @relayplane/adapters and, when an adapter
 * is found, EXECUTES the prompt against the provider with the provider key from
 * the environment. @relayplane/core depends on @relayplane/adapters, so on a
 * normal install the adapter is always found: every proxied request with an
 * env API key set made a second, hidden model call (the first 500 characters of
 * the prompt) to the provider's default URL. Found 2026-12-24 by the --offline
 * outbound sniffer test.
 *
 * Pinning an empty adapter registry makes run() take its "no adapter" branch,
 * which records the run and makes no request. That is the behaviour the call
 * sites were written for ("relay.run() has no adapters so records NULLs").
 */

interface EmptyAdapterRegistry {
  get(provider: string): Promise<null>;
}

const EMPTY_REGISTRY: EmptyAdapterRegistry = {
  get: async () => null,
};

/** Make relay.run() record-only. Returns the same instance. */
export function makeRelayRecordOnly<T extends object>(relay: T): T {
  Object.defineProperty(relay, 'adapterRegistry', {
    value: EMPTY_REGISTRY,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return relay;
}
