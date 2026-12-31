// Traces: BASED-UI-CONNECTIONS, BASED-CONN-SWITCH-FAILURE, BASED-WINDOW-RESTORE, BASED-SQLITE-FILE-OPEN, BASED-WINDOW-IDENTITY
import { writeFileSync } from "node:fs";
import { App, expect, test } from "./fixtures";

const PEOPLE = "create table people(id integer primary key, name text); insert into people values (1,'Ann');";

test("a new connection is tested, saved, renamed, and deleted in the dialog", async ({ app, core }) => {
  const { dialog, page } = app;
  core.sqliteFile("shop.db", PEOPLE);
  await app.open();
  await page.getByRole("button", { name: "Select a connection" }).click();
  await page.getByRole("button", { name: /New connection/ }).click();
  await app.field("Engine").selectOption({ label: "SQLite" });
  await app.field("Name").fill("shop");
  await app.field("Database file").fill(core.file("missing.db"));
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog).toContainText(/not found|no file|does not exist/i);
  await app.field("Database file").fill(core.file("shop.db"));
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog).toContainText(/SQLite \d/);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await app.connected("shop");
  await expect(app.object("people")).toBeVisible();
  await expect(page).toHaveTitle(/^shop/);

  await page.getByRole("button", { name: "Connection: shop" }).click();
  await page.getByRole("button", { name: "Edit connection" }).click();
  await app.field("Name").fill("store");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await app.connected("store");

  await page.getByRole("button", { name: "Connection: store" }).click();
  await page.getByRole("button", { name: "Edit connection" }).click();
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await dialog.getByRole("button", { name: "Confirm delete?" }).click();
  await expect(page.getByRole("button", { name: "Select a connection" })).toBeVisible();
  expect(await core.api("/api/connections")).toEqual([]);
});

test("a failed switch tells why and keeps the last connection", async ({ app, core }) => {
  await core.sqlite("shop", PEOPLE);
  await core.connection({ name: "gone", engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: core.file("gone.db") } });
  await app.connect("shop");
  await app.pickConnection("gone");
  await expect(app.main.getByRole("alert").first()).toContainText("gone");
  await app.connected("shop");
  await app.run("select name from people");
  await app.expectRows([["Ann"]]);
});

test("a window comes back with its connection, tabs, and text", async ({ app, core }) => {
  await core.sqlite("shop", PEOPLE);
  await app.connect("shop");
  await app.run("select name from people");
  await app.expectRows([["Ann"]]);
  await app.openData("people");
  // based saves the tabs a moment after the last change.
  await app.page.waitForTimeout(1500);
  await app.page.reload();
  await app.connected("shop");
  await expect(app.activeTab).toHaveText(/people/);
  await app.tab(/^select people/).click();
  await app.expectText("select name from people");
});

test("two windows have their own connection", async ({ app, core, browser }) => {
  await core.sqlite("shop", PEOPLE);
  await core.sqlite("depot", "create table boxes(id integer primary key);");
  const page = await browser.newPage();
  const second = new App(page, core, "w2");
  await app.connect("shop");
  await second.connect("depot");
  await expect(second.object("boxes")).toBeVisible();
  await expect(app.object("people")).toBeVisible();
  await app.run("select name from people");
  await app.expectRows([["Ann"]]);
  expect(second.errors).toEqual([]);
  await page.close();
});

test("a database file from the system opens in its own window, and makes one connection", async ({ app, core, browser }) => {
  core.sqliteFile("shop.db", PEOPLE);
  const open = `&open=${encodeURIComponent(core.file("shop.db"))}`;
  await app.open(open);
  await app.connected("shop.db");
  await expect(app.object("people")).toBeVisible();
  const page = await browser.newPage();
  const second = new App(page, core, "w2");
  await second.open(open);
  await second.connected("shop.db");
  expect(await core.api("/api/connections")).toHaveLength(1);
  await page.close();
});

test("a file that is not a database gives an error", async ({ app, core }) => {
  writeFileSync(core.file("notes.db"), "only text, not a database at all\n".repeat(40));
  await app.open(`&open=${encodeURIComponent(core.file("notes.db"))}`);
  await expect(app.main.getByRole("alert").first()).toContainText(/not a database/i);
});
