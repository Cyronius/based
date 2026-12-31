// Traces: BASED-UI-TABLE-EDIT, BASED-TABLE-EDIT-RETAIN, BASED-TABLE-COMMIT, BASED-FK-NAVIGATION, BASED-READONLY-CONNECTION, BASED-IMPORT-CSV-UI
import { writeFileSync } from "node:fs";
import { expect, test } from "./fixtures";

const SHOP = `create table people(id integer primary key, name text not null, boss integer references people(id));
  insert into people values (1,'Ann',null),(2,'Bo',1),(3,'Cy',1),(4,'Di',2);
  create table orders(id integer primary key, person integer references people(id), item text);
  insert into orders values (10,2,'pen'),(11,2,'cup'),(12,3,'hat');`;

test("cells and rows change only after Commit", async ({ app, core }) => {
  const query = await core.sqlite("shop", SHOP);
  await app.connect("shop");
  await app.openData("orders");
  await app.expectRows([["10", "2", "pen"], ["11", "2", "cup"], ["12", "3", "hat"]]);
  await app.editCell(2, 1, "mug");
  await expect(app.main).toContainText("1 pending");
  await app.button("Review SQL").click();
  await expect(app.main).toContainText(/UPDATE "orders" SET "item"/i);
  expect(query("select item from orders where id = 11")).toEqual([["cup"]]);
  await app.button("Commit").click();
  await expect(app.main).not.toContainText("pending");
  expect(query("select item from orders where id = 11")).toEqual([["mug"]]);

  await app.button("Add row").click();
  await app.editCell(0, 3, "13");
  await app.editCell(2, 3, "bag");
  await app.button("Commit").click();
  await expect(app.main).not.toContainText("pending");
  expect(query("select * from orders where id = 13")).toEqual([[13, null, "bag"]]);

  await app.editCell(2, 0, "lost");
  await app.button("Discard").click();
  await expect(app.cell(2, 0)).toHaveText("pen");
});

test("a refused commit keeps the edit and shows the reason", async ({ app, core }) => {
  const query = await core.sqlite("shop", SHOP);
  await app.connect("shop");
  await app.openData("orders");
  await app.editCell(1, 0, "99");
  await app.button("Commit").click();
  await expect(app.main).toContainText(/FOREIGN KEY constraint failed/i);
  await expect(app.cell(1, 0)).toHaveText("99");
  expect(query("select person from orders where id = 10")).toEqual([[2]]);
});

test("edits stay when another tab is open for a moment", async ({ app, core }) => {
  await core.sqlite("shop", SHOP);
  await app.connect("shop");
  await app.openData("orders");
  await app.editCell(2, 0, "ink");
  await app.openData("people");
  await app.expectRows([["1", "Ann", ""], ["2", "Bo", "1"], ["3", "Cy", "1"], ["4", "Di", "2"]]);
  await app.tab(/orders/).click();
  await expect(app.cell(2, 0)).toHaveText("ink");
});

test("foreign keys lead to the row, and to the rows that point here", async ({ app, core }) => {
  await core.sqlite("shop", SHOP);
  await app.connect("shop");
  await app.openData("orders");
  await app.expectRows([["10", "2", "pen"], ["11", "2", "cup"], ["12", "3", "hat"]]);
  await app.clickRow(0, 130, "right");
  await app.page.getByRole("button", { name: "Go to people row" }).click();
  await app.expectRows([["2", "Bo", "1"]]);
  await app.clickRow(0, 80, "right");
  await app.page.getByRole("button", { name: "orders (person)" }).click();
  await app.expectRows([["10", "2", "pen"], ["11", "2", "cup"]]);
  await app.main.getByText("person = 2").click();
  await app.expectRows([["10", "2", "pen"], ["11", "2", "cup"], ["12", "3", "hat"]]);
});

test("a read-only connection has no edit controls and refuses changes", async ({ app, core }) => {
  const query = await core.sqlite("shop", SHOP, { readOnly: true });
  await app.connect("shop");
  await expect(app.page.getByRole("contentinfo")).toContainText("read-only");
  await expect(app.page.getByRole("button", { name: "New table" })).toBeHidden();
  await app.run("delete from orders;");
  await expect(app.main.getByRole("alert")).toContainText(/read-only/i);
  await expect(app.button("Auto-commit")).toBeHidden();
  await app.openData("orders");
  await app.expectRows([["10", "2", "pen"], ["11", "2", "cup"], ["12", "3", "hat"]]);
  await expect(app.button("Add row")).toBeHidden();
  expect(query("select count(*) from orders")).toEqual([[3]]);
});

test("a CSV file imports into the table", async ({ app, core }) => {
  const query = await core.sqlite("shop", SHOP);
  writeFileSync(core.file("new.csv"), 'id,person,item\n20,1,"a, b"\n21,,cap\n');
  await core.answerDialogs(() => core.file("new.csv"));
  await app.connect("shop");
  await app.openData("orders");
  await app.button("Import CSV").click();
  await app.dialog.getByRole("button", { name: /Choose|Browse|Pick|Select/ }).click();
  await expect(app.dialog).toContainText("a, b");
  await app.dialog.getByRole("button", { name: /^Import/ }).click();
  await expect.poll(() => query("select * from orders where id >= 20")).toEqual([[20, 1, "a, b"], [21, null, "cap"]]);
});
