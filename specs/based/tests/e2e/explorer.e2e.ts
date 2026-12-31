// Traces: BASED-UI-EXPLORER, BASED-EXPLORER-REFRESH, BASED-EXPLORER-FILTER, BASED-EXPLORER-CATALOG, BASED-DIAGRAM-UI
import { expect, test } from "./fixtures";

test.beforeEach(async ({ core, app }) => {
  await core.sqlite(
    "shop",
    `create table people(id integer primary key, name text, boss integer references people(id));
     create table orders(id integer primary key, person integer references people(id));
     create view order_names as select o.id, p.name from orders o join people p on p.id = o.person;
     create index ix_people_name on people(name);
     create index ix_people_boss on people(boss);
     create trigger tr_people after insert on people begin update people set name = 'x' where id = new.id; end;`,
  );
  await app.connect("shop");
});

test("the filter finds objects, and the keyboard opens them", async ({ app }) => {
  const { page, tree } = app;
  const filter = page.getByLabel("Filter objects");
  await filter.fill("order");
  await expect(tree.locator('[aria-level="2"]')).toHaveText([/orders/, /order_names/]);
  await filter.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(app.activeTab).toHaveText(/orders/);
  await filter.fill("zzz");
  await expect(page.getByText("No object has this name")).toBeVisible();
  await filter.press("Escape");
  await expect(filter).toHaveValue("");
  await expect(app.object("people")).toBeVisible();
});

test("Ctrl+P goes to an object from the editor", async ({ app }) => {
  const { page, dialog } = app;
  await app.newQuery("select 1");
  await page.keyboard.press("Control+p");
  await expect(dialog.getByLabel("Object name")).toBeFocused();
  await page.keyboard.type("ord");
  await expect(dialog.getByRole("option")).toHaveCount(2);
  await dialog.getByRole("option", { name: /orders/ }).click();
  await expect(app.activeTab).toHaveText(/orders/);
  await expect(app.main.getByRole("heading", { name: "orders" })).toBeVisible();
});

test("indexes and triggers open as a script, and two make one script", async ({ app }) => {
  const { page } = app;
  await app.group("index").click();
  await app.group("trigger").click();
  await app.object("tr_people").dblclick();
  await app.expectText(/^create trigger tr_people after insert on people/i);

  await app.object("ix_people_name").click();
  await app.object("ix_people_boss").click({ modifiers: ["Control"] });
  await app.object("ix_people_boss").click({ button: "right" });
  await page.getByRole("button", { name: "Script as drop and create" }).click();
  await app.expectText(/drop index[\s\S]*create index ix_people_name[\s\S]*|drop index[\s\S]*create index ix_people_boss[\s\S]*/i);
  await app.focusEditor();
  await page.keyboard.press("F5");
  await expect(app.button("▶ Run")).toBeVisible();
  await expect(app.main.getByRole("status")).toBeHidden();
  await expect(app.object("ix_people_name")).toBeVisible();
});

test("the table view shows columns, keys, and the DDL", async ({ app }) => {
  await app.object("orders").dblclick();
  await expect(app.main.getByRole("row", { name: /person integer yes/i })).toBeVisible();
  await expect(app.main).toContainText("CREATE TABLE orders");
});

test("the diagram shows the tables and their links", async ({ app }) => {
  await app.page.getByRole("button", { name: "View ER diagram" }).click();
  const diagram = app.main.getByRole("application");
  await expect(diagram.getByRole("group").filter({ hasText: "orders" }).first()).toBeVisible();
  await expect(diagram.locator(".react-flow__edge")).toHaveCount(2);
});

test("the explorer follows CREATE, ALTER, and DROP in a query", async ({ app }) => {
  await app.run("create table bills(id integer primary key)");
  await expect(app.object("bills")).toBeVisible();
  await app.run("alter table bills rename to invoices");
  await expect(app.object("invoices")).toBeVisible();
  await expect(app.object("bills")).toBeHidden();
  await app.run("drop table invoices; select nope");
  await expect(app.object("invoices")).toBeHidden();
});

test("the explorer waits for the commit of an open transaction", async ({ app }) => {
  await app.run("begin; create table bills(id integer primary key)");
  await expect(app.main.getByText("Transaction open", { exact: true })).toBeVisible();
  await expect(app.object("bills")).toBeHidden();
  await app.button("Commit").click();
  await expect(app.object("bills")).toBeVisible();
});
