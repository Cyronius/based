// Traces: BASED-TUNNEL, BASED-TUNNEL-HOST-KEY — the parts that must not load the SSH client.
import type { Database } from "bun:sqlite";
import { settingStr } from "./connectionSettings";
import type { ConnectionConfig, HostKeyInfo } from "./types";

export type TunnelSecretKind = "ssh-password" | "ssh-key" | "socks5";

const SECRET_KINDS: TunnelSecretKind[] = ["ssh-password", "ssh-key", "socks5"];

/** One stored secret per kind, so an SSH password never goes to a proxy. */
export function tunnelAccount(cfg: ConnectionConfig): string | null {
  const mode = settingStr(cfg, "tunnel");
  const auth = settingStr(cfg, "sshAuth") ?? "password";
  const kind: TunnelSecretKind | null =
    mode === "socks5" ? "socks5" : mode !== "ssh" ? null : auth === "password" ? "ssh-password" : auth === "key" ? "ssh-key" : null;
  return kind && account(cfg.id, kind);
}

export function allTunnelAccounts(connectionId: string): string[] {
  return SECRET_KINDS.map((kind) => account(connectionId, kind));
}

function account(connectionId: string, kind: TunnelSecretKind): string {
  return `${connectionId}:tunnel:${kind}`;
}

export function usesTunnel(cfg: ConnectionConfig): boolean {
  return ["ssh", "socks5"].includes(settingStr(cfg, "tunnel") ?? "none");
}

export interface HostKeyStore {
  /** The trusted key in base64, or null. */
  get(host: string, port: number): string | null;
  trust(host: string, port: number, key: string): void;
}

export class SqliteHostKeyStore implements HostKeyStore {
  constructor(private readonly db: Database) {}

  get(host: string, port: number): string | null {
    return this.db.query<{ key: string }, [string, number]>("SELECT key FROM ssh_host_keys WHERE host = ? AND port = ?").get(host.toLowerCase(), port)?.key ?? null;
  }

  trust(host: string, port: number, key: string): void {
    this.db.run(
      "INSERT INTO ssh_host_keys (host, port, key, trusted_at) VALUES (?, ?, ?, ?) ON CONFLICT(host, port) DO UPDATE SET key = excluded.key, trusted_at = excluded.trusted_at",
      [host.toLowerCase(), port, key, new Date().toISOString()],
    );
  }
}

export class HostKeyError extends Error {
  constructor(readonly hostKey: HostKeyInfo) {
    super(
      hostKey.known
        ? `The SSH host key of ${hostKey.host} changed. Expected ${hostKey.known}, but the server sent ${hostKey.fingerprint}.`
        : `The SSH host key of ${hostKey.host} is not known yet: ${hostKey.fingerprint}.`,
    );
  }
}
