// Traces: BASED-TABLE-DESIGN
import { expect, test } from "./fixtures";

test("a new table with a key, an index, and a foreign key; then a change to it", async ({ app, core }) => {
  const query = await core.sqlite("shop", "create table customer(id integer primary key, name text not null); insert into customer values (1,'Ann'),(2,'Bo');");
  const { page, main } = app;
  const sql = main.getByLabel("SQL for this change");
  await app.connect("shop");
  await app.group("table").hover();
  await page.getByRole("button", { name: "New table" }).click();
  await main.getByLabel("Table name").fill("orders");
  await main.getByLabel("id is an auto number").check();
  await app.button("Add column").click();
  await page.keyboard.type("customer_id");
  await main.getByLabel("Type of customer_id").fill("INTEGER");
  await app.button("Add column").click();
  await page.keyboard.type("total");
  await main.getByLabel("Type of total").fill("REAL");
  await main.getByLabel("Default of total").fill("0");
  await main.getByLabel("total allows NULL").uncheck();
  await app.button("Add index").click();
  await main.getByLabel("Add a column to ix_orders_1").selectOption({ label: "customer_id" });
  await app.button("Add foreign key").click();
  await main.getByLabel("Referenced table").selectOption({ label: "customer" });
  await main.getByLabel("Column", { exact: true }).selectOption({ label: "customer_id" });
  await main.getByLabel("Referenced column").selectOption({ label: "id" });
  await main.getByLabel("On delete").selectOption({ label: "cascade" });
  await expect(sql).toContainText(/create table "?orders"?[\s\S]*foreign key[\s\S]*on delete cascade[\s\S]*create index/i);
  await app.button("Run in query tab").click();
  await expect(app.object("orders")).toBeVisible();
  expect(query("select name from sqlite_master where tbl_name = 'orders' and name not like 'sqlite%' order by name").flat()).toEqual(["ix_orders_1", "orders"]);

  await app.run("insert into orders(customer_id, total) values (1, 5), (2, 7)");
  await expect.poll(() => query("select count(*) from orders")).toEqual([[2]]);
  await app.object("orders").click({ button: "right" });
  await page.getByRole("button", { name: "Edit table…" }).click();
  await main.getByLabel("Name of total").fill("amount");
  await main.getByLabel("Type of amount").fill("NUMERIC");
  await expect(sql).toContainText("amount");
  await app.button("Run in query tab").click();
  await expect.poll(() => query("select name, type from pragma_table_info('orders')")).toEqual([["id", "INTEGER"], ["customer_id", "INTEGER"], ["amount", "NUMERIC"]]);
  expect(query("select * from orders")).toEqual([[1, 1, 5], [2, 2, 7]]);
});

test("a design tells when the table changed in the meantime", async ({ app, core }) => {
  const query = await core.sqlite("shop", "create table orders(id integer primary key, total real);");
  await app.connect("shop");
  await app.object("orders").click({ button: "right" });
  await app.page.getByRole("button", { name: "Edit table…" }).click();
  await app.main.getByLabel("Name of total").fill("amount");
  await app.run("alter table orders add column extra text");
  await expect.poll(() => query("select count(*) from pragma_table_info('orders')")).toEqual([[3]]);
  await app.tabAt(1).click();
  await app.button("Run in query tab").click();
  await expect(app.main.getByRole("alert")).toContainText(/changed/i);
  await app.button("Discard changes").click();
  await expect(app.main.getByLabel("Name of extra")).toBeVisible();
  await expect(app.main.getByLabel("Name of total")).toBeVisible();
});
