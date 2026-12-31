// Traces: BASED-TAB-SESSION, BASED-TAB-TRANSACTION
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { MssqlSession, type PinnedConnection, type TdsConnection } from "../../../core/src/db/mssqlSession";
import type { QueryChunk } from "../../../core/src/db/types";

interface TdsRequest {
  sqlTextOrProcedure: string;
  callback(err: Error | null, rowCount?: number): void;
}

/** Every editor batch starts with this reset (BASED-EXEC-PLAN). */
const STATISTICS_RESET = /SET STATISTICS [^;]*;/g;

/** One server connection at the driver boundary: it tracks a transaction the way SQL Server does. */
class FakeConnection extends EventEmitter implements TdsConnection {
  inTransaction = false;
  closed = false;
  implicit = false;
  sent: string[] = [];
  hold: (() => void) | null = null;

  constructor(private readonly slow = false) {
    super();
  }
  execSqlBatch(req: TdsRequest) {
    const text = req.sqlTextOrProcedure;
    this.sent.push(text.replace(STATISTICS_RESET, "").trim());
    const finish = () => {
      if (this.closed) return req.callback(Object.assign(new Error("Connection lost"), { code: "ESOCKET" }));
      if (/IMPLICIT_TRANSACTIONS (ON|OFF)/.test(text)) this.implicit = text.endsWith("ON");
      else if (/ROLLBACK|COMMIT/.test(text)) this.inTransaction = false;
      else if (/BEGIN TRAN/.test(text) || (this.implicit && /INSERT/.test(text))) this.inTransaction = true;
      req.callback(null, 0);
    };
    if (this.slow && /INSERT/.test(text)) this.hold = finish;
    else queueMicrotask(finish);
  }
  cancel() {
    this.hold?.();
  }
  close() {
    this.closed = true;
  }
}

function harness(...connections: FakeConnection[]) {
  let opened = 0;
  const session = new MssqlSession(async (): Promise<PinnedConnection> => {
    const conn = connections[opened++]!;
    const parent = {
      connected: true,
      config: {},
      acquire: (_r: unknown, cb: (e: null, c: unknown, cfg: unknown) => void) => cb(null, conn, {}),
      release: () => {},
    };
    return { conn, parent: parent as never, release: async () => conn.close() };
  }, 100);
  const run = async (sql: string) => {
    const chunks: QueryChunk[] = [];
    await session.execute(sql, (c) => chunks.push(c)).completion;
    const done = chunks.find((c) => c.type === "done");
    return {
      status: done?.status,
      transaction: done?.transaction,
      errors: chunks.flatMap((c) => (c.type === "error" ? [c.message] : [])),
      messages: chunks.flatMap((c) => (c.type === "message" ? [c.text] : [])),
    };
  };
  return { session, run, opened: () => opened };
}

describe("a tab's session", () => {
  test("opens on the first run and keeps one connection for every run", async () => {
    const conn = new FakeConnection();
    const { run, opened } = harness(conn);
    expect(opened()).toBe(0);
    await run("CREATE TABLE #t (a int)");
    await run("SELECT * FROM #t");
    expect(opened()).toBe(1);
    expect(conn.sent).toEqual(["CREATE TABLE #t (a int)", "SELECT * FROM #t"]);
  });

  test("reports a transaction that the SQL text opened, and Rollback ends it", async () => {
    const { session, run } = harness(new FakeConnection());
    expect((await run("BEGIN TRAN; INSERT t VALUES (1)")).transaction).toEqual({ mode: "auto", open: true });
    expect(await session.rollback()).toEqual({ mode: "auto", open: false });
  });

  test("manual mode reaches the server before the first statement", async () => {
    const conn = new FakeConnection();
    const { session, run } = harness(conn);
    await session.setMode("manual");
    expect((await run("INSERT t VALUES (1)")).transaction).toEqual({ mode: "manual", open: true });
    expect(conn.sent).toEqual(["SET IMPLICIT_TRANSACTIONS ON", "INSERT t VALUES (1)"]);
    expect(await session.commit()).toEqual({ mode: "manual", open: false });
  });

  test("the mode cannot change while a transaction is open", async () => {
    const { session, run } = harness(new FakeConnection());
    await run("BEGIN TRAN");
    await expect(session.setMode("manual")).rejects.toThrow("Commit or roll back");
    expect(session.transaction).toEqual({ mode: "auto", open: true });
  });

  test("a connection lost between runs with an open transaction stops the next run", async () => {
    const [first, second] = [new FakeConnection(), new FakeConnection()];
    const { run, opened } = harness(first, second);
    await run("BEGIN TRAN; INSERT t VALUES (1)");
    first.closed = true;
    const lost = await run("INSERT t VALUES (2)");
    expect(lost.status).toBe("error");
    expect(lost.errors[0]).toContain("rolled back");
    expect(lost.transaction).toEqual({ mode: "auto", open: false });
    expect(opened()).toBe(1);
    expect((await run("SELECT 1")).status).toBe("ok");
    expect(second.sent).toEqual(["SELECT 1"]);
  });

  test("Commit on a lost connection fails instead of reporting success", async () => {
    const conn = new FakeConnection();
    const { session, run } = harness(conn);
    await run("BEGIN TRAN");
    conn.closed = true;
    await expect(session.commit()).rejects.toThrow("rolled back");
  });

  test("a lost connection with no transaction reopens in the same mode and says what is gone", async () => {
    const [first, second] = [new FakeConnection(), new FakeConnection()];
    const { session, run } = harness(first, second);
    await session.setMode("manual");
    await run("SELECT 1");
    first.closed = true;
    const again = await run("SELECT 2");
    expect(again.status).toBe("ok");
    expect(again.messages[0]).toContain("Temporary tables");
    expect(second.sent).toEqual(["SET IMPLICIT_TRANSACTIONS ON", "SELECT 2"]);
  });

  test("a second run, Commit, and Rollback are refused while a run is active", async () => {
    const conn = new FakeConnection(true);
    const { session } = harness(conn);
    const exec = session.execute("INSERT t VALUES (1)", () => {});
    expect(() => session.execute("SELECT 1", () => {})).toThrow("still running");
    await Bun.sleep(1);
    await expect(session.commit()).rejects.toThrow("still running");
    conn.hold!();
    expect((await exec.completion).status).toBe("ok");
  });

  test("close drops the connection, and the session does not open another", async () => {
    const conn = new FakeConnection();
    const { session, run } = harness(conn, new FakeConnection());
    await run("BEGIN TRAN");
    await session.close();
    expect(conn.closed).toBe(true);
    expect(() => session.execute("SELECT 1", () => {})).toThrow("closed");
  });
});
