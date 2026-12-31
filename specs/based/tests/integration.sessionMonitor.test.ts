// Traces: BASED-SESSION-MONITOR
// Each server runs when its BASED_TEST_* variables are set.
import { expect, test } from "bun:test";
import { createAdapter, type ConnectionConfig, type DatabaseAdapter, type QueryChunk, type QuerySession, type ServerSessionInfo, type StopSession } from "@based/core";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const T = `mon_t${process.pid}`;
const server = (engine: string, database: string | undefined, settings: Record<string, unknown>) =>
  ({ id: engine, name: engine, engine, authType: `${engine}-password`, database, settings }) as unknown as ConnectionConfig;
const mysql = (port: string | undefined) =>
  server("mysql", env.BASED_TEST_MYSQL_DB, { host: env.BASED_TEST_MYSQL_HOST, port, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require" });

const cases = [
  { name: "SQL Server", live: DEV_DB_AVAILABLE, cfg: () => devConnection("monitor"), secret: devSecret, begin: "BEGIN TRAN", id: "SELECT @@SPID" },
  {
    name: "PostgreSQL",
    live: !!env.BASED_TEST_PG_HOST,
    cfg: () => server("postgres", env.BASED_TEST_PG_DB, { host: env.BASED_TEST_PG_HOST, port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require" }),
    secret: () => env.BASED_TEST_PG_PASSWORD ?? null,
    begin: "BEGIN",
    id: "SELECT pg_backend_pid()",
  },
  { name: "MySQL", live: !!env.BASED_TEST_MYSQL_HOST, cfg: () => mysql(env.BASED_TEST_MYSQL_PORT ?? "3306"), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null, begin: "BEGIN", id: "SELECT CONNECTION_ID()" },
  { name: "MariaDB", live: !!env.BASED_TEST_MARIADB_PORT, cfg: () => mysql(env.BASED_TEST_MARIADB_PORT), secret: () => env.BASED_TEST_MYSQL_PASSWORD ?? null, begin: "BEGIN", id: "SELECT CONNECTION_ID()" },
];

function start(tab: QuerySession, sql: string) {
  const chunks: QueryChunk[] = [];
  const done = tab.execute(sql, (c) => chunks.push(c)).completion.then(() => ({
    rows: chunks.flatMap((c) => (c.type === "rows" ? c.rows : [])),
    error: chunks.find((c) => c.type === "error")?.message ?? null,
  }));
  return done;
}

const refusal = (monitor: DatabaseAdapter, target: StopSession) => monitor.stopSession!(target).then(() => "stopped", (err: Error) => err.message);

async function until(monitor: DatabaseAdapter, id: string, ok: (s: ServerSessionInfo) => boolean): Promise<ServerSessionInfo> {
  for (let i = 0; i < 50; i++) {
    const found = (await monitor.listSessions!()).sessions.find((s) => s.id === id);
    if (found && ok(found)) return found;
    await Bun.sleep(100);
  }
  throw new Error(`Session ${id} did not reach the state: ${JSON.stringify((await monitor.listSessions!()).sessions)}`);
}

for (const c of cases) {
  test.skipIf(!c.live)(`BASED-SESSION-MONITOR: ${c.name} shows who blocks whom, and ends only the session that was chosen`, async () => {
    const open = async () => {
      const a = await createAdapter(c.cfg(), c.secret);
      await a.connect();
      return a;
    };
    const [monitor, one, two] = await Promise.all([open(), open(), open()]);
    const [holder, waiter] = [one.openSession!(), two.openSession!()];
    let blocked: ReturnType<typeof start> | null = null;
    try {
      expect((await start(holder, `CREATE TABLE ${T} (id int PRIMARY KEY, n int); INSERT INTO ${T} VALUES (1, 1), (2, 2);`)).error).toBeNull();
      const holderId = String((await start(holder, c.id)).rows[0]![0]);
      const waiterId = String((await start(waiter, c.id)).rows[0]![0]);
      await start(holder, `${c.begin}; UPDATE ${T} SET n = 5 WHERE id = 1;`);

      const update = `UPDATE ${T} SET n = 6 WHERE id = 1`;
      blocked = start(waiter, update);
      const waiting = await until(monitor, waiterId, (s) => s.blockedBy.length > 0);
      expect(waiting).toMatchObject({ state: "waiting", blockedBy: [holderId] });
      expect(waiting.sql).toContain(T);
      const holding = await until(monitor, holderId, () => true);
      expect(holding).toMatchObject({ state: "idle in transaction", inTransaction: true, blockedBy: [] });
      const { sessions, note } = await monitor.listSessions!();
      expect(note).toBeNull();
      expect(sessions.some((s) => s.state === "running" && /pg_stat_activity|dm_exec_sessions|PROCESSLIST/.test(s.sql ?? ""))).toBe(false);

      const locks = await monitor.listLocks!(waiterId);
      expect(locks.some((l) => l.object.includes(T))).toBe(true);
      expect(locks.some((l) => !l.granted)).toBe(true);

      if (monitor.capabilities.stopSession!.includes("cancel")) {
        await monitor.stopSession!({ id: waiterId, token: waiting.token, how: "cancel" });
        expect((await blocked).error).not.toBeNull();
        expect((await start(waiter, "SELECT 7")).rows).toEqual([[7]]);
        blocked = start(waiter, update);
        await until(monitor, waiterId, (s) => s.blockedBy.length > 0);
      }
      if (holding.token) {
        const other = holding.token.replace(/\d(?=\D*$)/, (d) => String((Number(d) + 1) % 10));
        expect(await refusal(monitor, { id: holderId, token: other, how: "end" })).toContain("ended already");
      }
      expect(await refusal(monitor, { id: "1; DROP TABLE x", token: "x", how: "end" })).toContain("not a session id");

      await monitor.stopSession!({ id: holderId, token: holding.token, how: "end" });
      expect((await blocked).error).toBeNull();
      expect((await start(waiter, `SELECT n FROM ${T} WHERE id = 1`)).rows).toEqual([[6]]);
      expect((await monitor.listSessions!()).sessions.some((s) => s.id === holderId)).toBe(false);
    } finally {
      await holder.close().catch(() => {});
      await blocked;
      await start(waiter, `DROP TABLE ${T}`);
      await waiter.close();
      await Promise.all([monitor, one, two].map((a) => a.disconnect().catch(() => {})));
    }
  }, 60_000);
}

test.skipIf(!env.BASED_TEST_PG_HOST)("BASED-SESSION-MONITOR: a PostgreSQL account without pg_read_all_stats sees that others exist, and a note", async () => {
  const [, pg] = cases;
  const role = `mon_low${process.pid}`;
  const password = crypto.randomUUID();
  const admin = await createAdapter(pg!.cfg(), pg!.secret);
  await admin.connect();
  const tab = admin.openSession!();
  expect((await start(tab, `CREATE ROLE ${role} LOGIN PASSWORD '${password}'`)).error).toBeNull();
  const cfg = pg!.cfg();
  const low = await createAdapter({ ...cfg, settings: { ...cfg.settings, username: role } } as ConnectionConfig, () => password);
  try {
    await low.connect();
    const { sessions, note } = await low.listSessions!();
    expect(note).toContain("pg_read_all_stats");
    const other = sessions.find((s) => s.user === env.BASED_TEST_PG_USER)!;
    expect(other.state).toBe("unknown");
    expect(await refusal(low, { id: other.id, token: other.token, how: "end" })).toContain("does not stop it");
  } finally {
    await low.disconnect();
    await start(tab, `DROP ROLE ${role}`);
    await tab.close();
    await admin.disconnect();
  }
});
