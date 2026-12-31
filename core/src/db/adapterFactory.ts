// Traces: BASED-LANCE-ENGINE, BASED-CONN-TEST, BASED-LAZY-ENGINES, BASED-ENGINE-REGISTRY
// Adapter construction now resolves through the engine registry (../engines/registry), so this file
// no longer holds a switch: every consumer holds the DatabaseAdapter interface, never a concrete
// class, and adding an engine is adding a descriptor rather than editing here. engineOf remains the
// back-compat seam — legacy configs have no `engine` field and must keep behaving as MSSQL.
import { createAdapterFor, engineOf, type AdapterOptions } from "../engines/registry";
import { HostKeyError } from "./tunnelConfig";
import type { SecretProvider } from "./entra";
import type { ConnectionConfig, DatabaseAdapter, TestResult } from "./types";

export { engineOf };

export function createAdapter(
  cfg: ConnectionConfig,
  getSecret: SecretProvider,
  opts?: AdapterOptions,
): Promise<DatabaseAdapter> {
  return createAdapterFor(cfg, getSecret, opts);
}

// Traces: BASED-CONN-TEST — engine-agnostic: build the adapter, run its own probe, tear down.
export async function testConnection(
  cfg: ConnectionConfig,
  getSecret: SecretProvider,
  opts?: AdapterOptions,
): Promise<TestResult> {
  let adapter: DatabaseAdapter;
  try {
    adapter = await createAdapter(cfg, getSecret, opts);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), ...(err instanceof HostKeyError ? { hostKey: err.hostKey } : {}) };
  }
  return adapter.probe();
}
