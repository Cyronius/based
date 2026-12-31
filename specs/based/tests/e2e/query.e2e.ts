// Traces: BASED-UI-TABS, BASED-UI-RESULTS, BASED-UI-QUERY-ERROR
import { expect, test } from "./fixtures";

const PEOPLE = "create table people(id integer primary key, name text); insert into people values (1,'Ann'),(2,'Bo'),(3,null);";

test.beforeEach(async ({ core, app }) => {
  await core.sqlite("shop", PEOPLE);
  await app.connect("shop");
});

test("a script shows one result tab for each statement", async ({ app }) => {
  await app.run("select id, name from people order by id;\nselect 'x' as letter, 4 as four;");
  const sets = app.main.getByRole("tablist", { name: "Result sets" });
  await expect(sets.getByRole("tab")).toHaveText(["1 · 3 rows", "2 · 1 row"]);
  await sets.getByRole("tab").nth(0).click();
  await app.expectRows([["1", "Ann"], ["2", "Bo"], ["3", ""]]);
  await sets.getByRole("tab").nth(1).click();
  await app.expectRows([["x", "4"]]);
  await app.main.getByRole("tab", { name: "Text", exact: true }).click();
  await expect(app.main.getByText(/letter\s+four/)).toBeVisible();
});

test("an error names its statement and its line goes to the text", async ({ app }) => {
  await app.run("select 1 as a;\n\nselect nope from people;\nselect 2;");
  await expect(app.main.getByRole("status")).toHaveText("Stopped at statement 2 of 3");
  await expect(app.main.getByRole("alert")).toContainText("no such column: nope");
  await app.main.getByRole("button", { name: "Line 3 · go to line" }).click();
  await app.page.keyboard.insertText("-- here ");
  await app.expectText("select 1 as a;\n\n-- here select nope from people;\nselect 2;");
});

test("Ctrl+Enter runs the statement at the cursor, and F5 runs the selection", async ({ app }) => {
  await app.newQuery("select 1 as a;\nselect 2 as b;");
  await app.page.keyboard.press("Control+Enter");
  await app.expectRows([["2"]]);
  await app.page.keyboard.press("Control+Home");
  await app.page.keyboard.press("Shift+End");
  await app.page.keyboard.press("F5");
  await app.expectRows([["1"]]);
});

test("Cancel stops a query that does not end", async ({ app }) => {
  await app.run("with recursive n(i) as (select 1 union all select i + 1 from n) select count(*) from n;");
  await app.button(/Cancel/).click();
  await expect(app.button(/Run/)).toBeVisible();
  await app.button(/^Output/).click();
  await expect(app.main).toContainText(/cancel/i);
  await app.run("select 7 as after");
  await app.expectRows([["7"]]);
});

test("completion offers the tables of the database", async ({ app }) => {
  await app.newQuery();
  await app.page.keyboard.type("select * from peo", { delay: 40 });
  await expect(app.page.locator(".suggest-widget .monaco-list-row", { hasText: "people" })).toBeVisible();
  await app.page.keyboard.press("Enter");
  await app.expectText(/^select \* from "?people"?$/);
});

test("the history keeps a query and opens it again", async ({ app }) => {
  await app.run("select 41 + 1 as answer");
  await app.expectRows([["42"]]);
  await app.closeTab.click();
  await app.page.getByRole("tab", { name: "History" }).click();
  await app.page.getByText("select 41 + 1 as answer").first().click();
  await app.page.getByRole("button", { name: "Open in new tab" }).click();
  await app.expectText("select 41 + 1 as answer");
});
