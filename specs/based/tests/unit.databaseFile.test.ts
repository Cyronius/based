// Traces: BASED-SQLITE-FILE-OPEN
import { expect, test } from "bun:test";
import type { ConnectionConfig } from "../../../ui/src/api/types";
import { connectionForFile, fileName, isDatabaseFile } from "../../../ui/src/lib/databaseFile";

const conn = (id: string, engine: string, path: string) => ({ id, engine, settings: { path } }) as unknown as ConnectionConfig;

test("BASED-SQLITE-FILE-OPEN: database files by extension", () => {
  expect(["a.db", "C:\\x\\A.SQLITE3", "/x/y.s3db", "q.sql", "db", "a.db.sql"].map(isDatabaseFile)).toEqual([true, true, true, false, false, false]);
  expect([fileName("C:\\x\\a.db"), fileName("/x/b.sqlite")]).toEqual(["a.db", "b.sqlite"]);
});

test("BASED-SQLITE-FILE-OPEN: finds the saved connection of a file", () => {
  const list = [conn("lance", "lancedb", "C:/Data/A.db"), conn("win", "sqlite", "C:/Data/A.db"), conn("unix", "sqlite", "/data/A.db")];
  expect(connectionForFile(list, "c:\\data\\a.db")?.id).toBe("win");
  expect(connectionForFile(list, "/data/A.db")?.id).toBe("unix");
  expect(connectionForFile(list, "/data/a.db")).toBeUndefined();
});
