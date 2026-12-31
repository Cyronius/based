// Traces: BASED-EXPORT-FULL, BASED-FILE-OPEN-SQL, BASED-UI-TABS, BASED-TRANSFER-UI
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { App } from "./fixtures";
import { expect, startPostgres, test } from "./fixtures";

const SHOP = `create table people(id integer primary key, name text, at datetime);
  with recursive n(i) as (select 1 union all select i + 1 from n where i < 1200) insert into people select i, 'p' || i, '2026-02-03 04:05:06' from n;`;

async function exportAll(app: App, format: string): Promise<void> {
  await app.button("Export ▾").click();
  await app.page.getByRole("menuitem", { name: `All rows to ${format}…` }).click();
}

test("all rows of a table go to a file, not only the page on screen", async ({ app, core }) => {
  await core.sqlite("shop", SHOP);
  const names = await core.answerDialogs((r) => core.file(r.defaultName!));
  await app.connect("shop");
  await app.openData("people");
  for (const [format, file] of [["CSV", "people.csv"], ["JSON", "people.json"], ["SQL INSERT", "people.sql"], ["Excel", "people.xlsx"]] as const) {
    await exportAll(app, format);
    const status = app.page.getByText(`Saved ${file} · 1,200 rows`);
    await expect(status).toBeVisible();
    await app.page.getByRole("contentinfo").getByRole("button", { name: "Close" }).first().click();
  }
  expect(names).toEqual(["people.csv", "people.json", "people.sql", "people.xlsx"]);
  expect(readFileSync(core.file("people.csv"), "utf8").trim().split(/\r?\n/)).toHaveLength(1201);
  expect(JSON.parse(readFileSync(core.file("people.json"), "utf8"))).toHaveLength(1200);
  const copy = core.sqliteFile("copy.db", `create table people(id integer primary key, name text, at datetime); ${readFileSync(core.file("people.sql"), "utf8")}`);
  expect(copy("select count(*), max(name) from people")).toEqual([[1200, "p999"]]);
});

test("a query export sends the values of its parameters again", async ({ app, core }) => {
  await core.sqlite("shop", SHOP);
  const names = await core.answerDialogs(() => core.file("out.csv"));
  await app.connect("shop");
  await app.run("select id from people where id > :low");
  await app.page.keyboard.type("1197");
  await app.page.keyboard.press("Enter");
  await app.expectRows([["1198"], ["1199"], ["1200"]]);
  await exportAll(app, "CSV");
  await expect(app.page.getByText("Saved out.csv · 3 rows")).toBeVisible();
  expect(names).toHaveLength(1);
  expect(readFileSync(core.file("out.csv"), "utf8")).toMatch(/id\r?\n1198\r?\n1199\r?\n1200/);
});

test("a cancelled export leaves no file", async ({ app, core }) => {
  await core.sqlite("shop", SHOP);
  await core.answerDialogs(() => core.file("endless.csv"));
  await app.connect("shop");
  await app.run("select a.id from people a, people b, (select 1 union select 2 union select 3)");
  await expect(app.main.getByText(/4,320,000 rows/).first()).toBeVisible({ timeout: 30_000 });
  await exportAll(app, "CSV");
  await app.page.getByRole("button", { name: "Cancel export" }).click();
  await expect(app.page.getByRole("button", { name: "Cancel export" })).toBeHidden();
  await expect.poll(() => existsSync(core.file("endless.csv"))).toBe(false);
});

test("a .sql file opens, is changed, and is saved", async ({ app, core }) => {
  await core.sqlite("shop", SHOP);
  writeFileSync(core.file("report.sql"), "select 1 as one;\n");
  await core.answerDialogs((r) => core.file(r.kind === "open-file" ? "report.sql" : "second.sql"));
  await app.connect("shop");
  await app.button("Open…").click();
  await expect(app.activeTab).toHaveText(/report\.sql/);
  await app.expectText("select 1 as one;\n");
  await app.focusEditor();
  await app.page.keyboard.press("Control+End");
  await app.page.keyboard.insertText("select 2 as two;");
  await app.page.keyboard.press("Control+s");
  await expect.poll(() => readFileSync(core.file("report.sql"), "utf8").replaceAll("\r\n", "\n")).toBe("select 1 as one;\nselect 2 as two;");
  await app.button("Save As…").click();
  await expect.poll(() => existsSync(core.file("second.sql"))).toBe(true);
  await expect(app.activeTab).toHaveText(/second\.sql/);
});

test("a table copies to another engine", async ({ app, core }) => {
  const postgres = await startPostgres();
  try {
    await core.sqlite("shop", SHOP);
    await core.connection(postgres.input);
    const { page, dialog } = app;
    await app.connect("shop");
    await app.object("people").click({ button: "right" });
    await page.getByRole("button", { name: "Copy to a connection…" }).click();
    await dialog.getByLabel("To connection").selectOption({ label: "pg" });
    await dialog.getByLabel("Name of the copy of people").fill("folk");
    await page.keyboard.press("Tab");
    await expect(dialog.getByLabel("Type of at in the copy")).toHaveValue(/timestamp/);
    await dialog.getByRole("button", { name: "Copy", exact: true }).click();
    await expect(page.getByText(/Copy to pg: .*1,200 rows/)).toBeVisible();
    await app.connect("pg");
    await app.run("select count(*) as n, min(at)::text as at from folk");
    await app.expectRows([["1200", "2026-02-03 04:05:06"]]);
  } finally {
    postgres.stop();
  }
});
