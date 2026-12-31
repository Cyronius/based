// Traces: BASED-SAVED-QUERIES
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer, type SavedQuery } from "@based/core";

const dir = mkdtempSync(join(tmpdir(), "based-saved-"));
const server = startServer({ token: "saved", dbPath: join(dir, "app.db"), agentDbPath: join(dir, "agent.db") });
afterAll(() => server.stop());

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${server.url}${path}`, { method, headers: { authorization: "Bearer saved", "content-type": "application/json" }, body: body && JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as T };
}
const names = async (connectionId: string) => (await call<SavedQuery[]>("GET", `/api/saved-queries?connectionId=${connectionId}`)).body.map((q) => q.name);

test("BASED-SAVED-QUERIES: scope, edit, delete, and a deleted connection", async () => {
  const connect = async (name: string) =>
    (await call<{ id: string }>("POST", "/api/connections", { name, engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: join(dir, `${name}.db`) } })).body.id;
  const [a, b] = [await connect("a"), await connect("b")];
  const save = (name: string, connectionId: string | null, id?: string) => call<SavedQuery>("POST", "/api/saved-queries", { id, name, sql: "SELECT 1", connectionId });

  const own = (await save(" zebra ", a)).body;
  const shared = (await save("Apple", null)).body;
  expect(await names(a)).toEqual(["Apple", "zebra"]);
  expect(await names(b)).toEqual(["Apple"]);

  await save("banana", b, shared.id);
  expect(await names(a)).toEqual(["zebra"]);
  expect(await names(b)).toEqual(["banana"]);

  expect((await save("  ", a)).status).toBe(400);
  await call("DELETE", `/api/connections/${a}`);
  expect(await names(b)).toEqual(["banana", "zebra"]);
  await call("DELETE", `/api/saved-queries/${own.id}`);
  expect(await names(b)).toEqual(["banana"]);
});
