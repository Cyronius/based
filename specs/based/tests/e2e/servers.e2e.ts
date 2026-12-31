// The same steps on each server engine. An engine without its BASED_TEST_* variables is skipped; see docs/development.md.
// Traces: BASED-UI-CONNECTIONS, BASED-TABLE-COMMIT, BASED-SESSION-MONITOR, BASED-ESTIMATED-PLAN, BASED-QUERY-ERROR-LINE
import { writeFileSync } from "node:fs";
import type { App } from "./fixtures";
import { expect, test } from "./fixtures";

const env = process.env;

interface Server {
  engine: string;
  on: boolean;
  fields: Record<string, string>;
  options?: Record<string, string>;
  off?: string[];
  table: string;
  autoNumber: string;
  begin: string;
}

const SERVERS: Server[] = [
  {
    engine: "SQL Server",
    on: !!env.BASED_TEST_USER,
    fields: { Server: env.BASED_TEST_SERVER!, Database: env.BASED_TEST_DB!, Username: env.BASED_TEST_USER!, Password: env.BASED_TEST_PASSWORD! },
    options: { Authentication: "SQL login" },
    off: ["Encrypt connection"],
    table: "dbo.e2e_people",
    autoNumber: "int identity primary key",
    begin: "begin transaction",
  },
  {
    engine: "PostgreSQL",
    on: !!env.BASED_TEST_PG_HOST,
    fields: { Host: env.BASED_TEST_PG_HOST!, Port: env.BASED_TEST_PG_PORT ?? "5432", Database: env.BASED_TEST_PG_DB!, Username: env.BASED_TEST_PG_USER!, Password: env.BASED_TEST_PG_PASSWORD! },
    options: { Encryption: env.BASED_TEST_PG_TLS === "off" ? "Off" : "On, but accept any certificate" },
    table: "public.e2e_people",
    autoNumber: "int generated always as identity primary key",
    begin: "begin",
  },
  {
    engine: "MySQL / MariaDB",
    on: !!env.BASED_TEST_MYSQL_HOST,
    fields: { Host: env.BASED_TEST_MYSQL_HOST!, Port: env.BASED_TEST_MYSQL_PORT ?? "3306", Database: env.BASED_TEST_MYSQL_DB!, Username: env.BASED_TEST_MYSQL_USER!, Password: env.BASED_TEST_MYSQL_PASSWORD! },
    options: { Encryption: env.BASED_TEST_MYSQL_TLS === "off" ? "Off" : "On, but accept any certificate" },
    table: "e2e_people",
    autoNumber: "int auto_increment primary key",
    begin: "begin",
  },
];

async function ran(app: App, sql: string): Promise<void> {
  await app.run(sql);
  await expect(app.page.getByRole("contentinfo")).toContainText("last run: ok");
}

for (const s of SERVERS) {
  test.describe(s.engine, () => {
    test.skip(!s.on, "no server is set");
    // The tests of one server share its table.
    test.describe.configure({ mode: "serial" });

    test.beforeEach(async ({ app }) => {
      await app.open();
      await app.page.getByRole("button", { name: "Select a connection" }).click();
      await app.page.getByRole("button", { name: /New connection/ }).click();
      await app.field("Engine").selectOption({ label: s.engine });
      await app.field("Name").fill("server");
      for (const [label, option] of Object.entries(s.options ?? {})) await app.field(label).selectOption({ label: option });
      for (const [label, value] of Object.entries(s.fields)) await app.field(label).fill(value);
      for (const label of s.off ?? []) await app.dialog.getByLabel(label).uncheck();
      await app.dialog.getByRole("button", { name: "Save", exact: true }).click();
      await app.connected("server");
      await ran(app, `drop table if exists ${s.table}; create table ${s.table}(id ${s.autoNumber}, name varchar(40) not null, credit decimal(10,2)); insert into ${s.table}(name, credit) values ('Ann', 1.5), ('Bo', null);`);
      await app.connect("server");
    });

    test("rows are edited, and completion knows the table", async ({ app }) => {
      await app.openData(s.table);
      await expect(app.cell(1, 0)).toHaveText("Ann");
      await app.editCell(1, 0, "Anna");
      await app.button("Commit").click();
      await expect(app.main).not.toContainText("pending");
      await app.run(`select name from ${s.table} order by id`);
      await app.expectRows([["Anna"], ["Bo"]]);
      await app.newQuery();
      await app.page.keyboard.type("select * from e2e_pe", { delay: 40 });
      await expect(app.page.locator(".suggest-widget .monaco-list-row", { hasText: "e2e_people" }).first()).toBeVisible();
    });

    test("a CSV file imports", async ({ app, core }) => {
      writeFileSync(core.file("new.csv"), "name,credit\nCy,2.25\nDi,\n");
      await core.answerDialogs(() => core.file("new.csv"));
      await app.openData(s.table);
      await app.button("Import CSV").click();
      await app.dialog.getByRole("button", { name: "Choose file…" }).click();
      await app.dialog.getByRole("button", { name: "Import", exact: true }).click();
      await expect(app.dialog).toContainText("Import complete — 2 inserted");
    });

    test("an error shows its line, and a plan shows without a run", async ({ app }) => {
      await app.run(`select 1 as a;\n\nselect nope from ${s.table};`);
      await expect(app.main.getByRole("button", { name: /^Line 3 / })).toBeVisible();
      await app.newQuery(`select name from ${s.table} where credit > 1`);
      await app.page.keyboard.press("Control+l");
      await expect(app.main.getByText("Estimated plan.", { exact: false })).toBeVisible();
      await expect(app.plan(/scan/i)).toBeVisible();
    });

    test("the session monitor shows who blocks whom, and ends the blocker", async ({ app }) => {
      const change = (name: string) => `update ${s.table} set name = '${name}' where id = 1`;
      await app.newQuery(`${s.begin};\n${change("blocker")};`);
      await app.page.keyboard.press("F5");
      await expect(app.main.getByText("Transaction open", { exact: true })).toBeVisible();
      await app.run(change("waiter"));
      await app.page.getByRole("button", { name: "Sessions", exact: true }).click();
      await expect(app.main.getByText(/^Waits for/).or(app.main.getByText(/blocks/i)).first()).toBeVisible();
      await app.main.locator("tbody > tr").first().click();
      await app.button("End session…").click();
      await app.dialog.getByRole("button", { name: "End session", exact: true }).click();
      await expect(app.dialog).toBeHidden();
      await app.run(`select name from ${s.table} where id = 1`);
      await app.expectRows([["waiter"]]);
    });
  });
}
