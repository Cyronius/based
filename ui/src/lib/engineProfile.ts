// Traces: BASED-ENGINE-PROFILE-WIRE
// Reading a connection through its engine's served profile. Every helper here replaces a place the
// UI used to compare an engine id or index a hardcoded Record<AuthType, string> — both of which
// silently produce wrong output (or `undefined`) for an engine added after they were written.
import type { DialectId } from "@based/sql";
import { engineOf, type ConnectionConfig, type EngineProfile } from "../api/types";

export function profileFor(conn: { engine?: string }, profiles: EngineProfile[]): EngineProfile | undefined {
  return profiles.find((p) => p.id === engineOf(conn));
}

/** The human label of a connection's auth mode. Falls back to the raw id rather than to
 *  `undefined`, which is what a hardcoded Record produced for an unrecognized auth type. */
export function authLabel(conn: ConnectionConfig, profiles: EngineProfile[]): string {
  return profileFor(conn, profiles)?.authModes.find((m) => m.id === conn.authType)?.label ?? conn.authType;
}

/** The connection's primary target (server, uri, account …), for the status bar and connection menu. */
export function connTarget(conn: ConnectionConfig, profiles: EngineProfile[]): string {
  const profile = profileFor(conn, profiles);
  return String(conn.settings?.[profile?.subtitleField ?? "server"] ?? "") || conn.database || "";
}

type ConnectionState = { connections: ConnectionConfig[]; activeConnectionId: string | null; engines: EngineProfile[] };

export function activeProfile(s: ConnectionState): EngineProfile | undefined {
  const conn = s.connections.find((c) => c.id === s.activeConnectionId);
  return conn && profileFor(conn, s.engines);
}

/** The lexing rules for SQL text on the active connection. */
export function activeDialect(s: ConnectionState): DialectId {
  return activeProfile(s)?.dialect ?? "tsql";
}

/** Identifier quoting for SQL the UI generates itself. Falls back to double quotes, which is the
 *  SQL standard and correct for every engine here except SQL Server. */
export function quoteIdent(name: string, profile: EngineProfile | undefined): string {
  const q = profile?.quote ?? { open: '"', close: '"', escape: '""' };
  return `${q.open}${name.split(q.close).join(q.escape)}${q.close}`;
}
