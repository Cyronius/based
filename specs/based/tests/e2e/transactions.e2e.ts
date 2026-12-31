// Traces: BASED-TAB-TRANSACTION, BASED-TAB-TRANSACTION-CLOSE, BASED-TAB-SESSION
import { expect, test } from "./fixtures";
import type { App } from "./fixtures";

let names: () => unknown[];

test.beforeEach(async ({ core, app }) => {
  const query = await core.sqlite("shop", "create table people(id integer primary key, name text); insert into people values (1,'Ann');");
  names = () => query("select name from people order by id").flat();
  await app.connect("shop");
});

async function change(app: App, sql: string): Promise<void> {
  await app.newQuery(sql);
  await app.button("Auto-commit").click();
  await app.page.keyboard.press("F5");
  await expect(app.main.getByText("Transaction open", { exact: true })).toBeVisible();
}

test("a manual change waits for Commit", async ({ app }) => {
  await change(app, "insert into people values (2,'Bo')");
  expect(names()).toEqual(["Ann"]);
  await app.button("Commit").click();
  await expect(app.main.getByText("Transaction open", { exact: true })).toBeHidden();
  expect(names()).toEqual(["Ann", "Bo"]);
});

test("Roll back drops the change", async ({ app }) => {
  await change(app, "delete from people");
  await app.button("Roll back").click();
  await expect(app.main.getByText("Transaction open", { exact: true })).toBeHidden();
  expect(names()).toEqual(["Ann"]);
});

test("another tab does not see an open change", async ({ app }) => {
  await change(app, "insert into people values (2,'Bo')");
  await app.run("select count(*) as n from people");
  await app.expectRows([["1"]]);
});

test("based asks before it closes a tab with an open transaction", async ({ app }) => {
  await change(app, "insert into people values (2,'Bo')");
  await app.closeTab.click();
  await expect(app.dialog).toContainText("changes that are not committed");
  await app.dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(app.tab(/insert people/)).toBeVisible();

  await app.closeTab.click();
  await app.dialog.getByRole("button", { name: "Commit" }).click();
  await expect(app.tab(/insert people/)).toBeHidden();
  expect(names()).toEqual(["Ann", "Bo"]);

  await change(app, "delete from people");
  await app.page.keyboard.press("Control+w");
  await app.dialog.getByRole("button", { name: "Roll back" }).click();
  await expect(app.dialog).toBeHidden();
  expect(names()).toEqual(["Ann", "Bo"]);
});

test("after a crash of the core, based tells that the transaction is gone", async ({ app, core }) => {
  await change(app, "insert into people values (2,'Bo')");
  await core.kill();
  await core.start();
  await expect(app.main.getByRole("alert").first()).toContainText("rolled back the open transaction in insert people");
  await expect(app.main.getByText("Transaction open", { exact: true })).toBeHidden();
  expect(names()).toEqual(["Ann"]);
});
