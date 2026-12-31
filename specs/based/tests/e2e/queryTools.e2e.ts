// Traces: BASED-QUERY-PARAMS, BASED-SQL-FORMAT, BASED-SAVED-QUERIES, BASED-ESTIMATED-PLAN, BASED-UI-EXEC-PLAN
import { expect, test } from "./fixtures";

test.beforeEach(async ({ core, app }) => {
  await core.sqlite("shop", "create table people(id integer primary key, name text); insert into people values (1,'Ann'),(2,'O''Brien');");
  await app.connect("shop");
});

test("a query with parameters asks for the values and keeps them", async ({ app }) => {
  const { dialog, page } = app;
  await app.run("select * from people where name = :name and id > :low");
  await expect(dialog.getByLabel("name", { exact: true })).toBeFocused();
  await page.keyboard.type("O'Brien");
  await dialog.getByLabel("low", { exact: true }).fill("1");
  await page.keyboard.press("Enter");
  await app.expectRows([["2", "O'Brien"]]);

  await app.focusEditor();
  await page.keyboard.press("F5");
  await expect(dialog.getByLabel("name", { exact: true })).toHaveValue("O'Brien");
  await dialog.getByLabel("Type of low").selectOption("number");
  await dialog.getByLabel("low", { exact: true }).fill("x");
  await page.keyboard.press("Enter");
  await expect(dialog).toContainText("Enter a number");
  await dialog.getByLabel("low", { exact: true }).fill("0");
  await dialog.getByLabel("name", { exact: true }).fill("Ann");
  await page.keyboard.press("Enter");
  await app.expectRows([["1", "Ann"]]);
});

test("Format changes the layout, keeps broken statements, and undoes in one step", async ({ app }) => {
  const sql = "select a,b from people where id in(1,2);\nselect ((1 from t;";
  await app.newQuery(sql);
  await app.button("Format").click();
  await app.expectText(/^select\n\s+a,\n\s+b\nfrom\n\s+people\n[\s\S]*select \(\(1 from t;$/);
  await app.focusEditor();
  await app.page.keyboard.press("Control+z");
  await app.expectText(sql);
});

test("a saved query can be found, completed, opened, and deleted", async ({ app }) => {
  const { page, dialog } = app;
  await app.newQuery("select name from people where id = 1");
  await page.getByRole("tab", { name: "Saved" }).click();
  await page.getByRole("button", { name: "Save a query" }).click();
  await expect(dialog.getByLabel("SQL", { exact: true })).toHaveValue("select name from people where id = 1");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toContainText("Give the query a name.");
  await dialog.getByLabel("Name", { exact: true }).fill("annlookup");
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toBeHidden();

  await app.newQuery();
  await page.keyboard.type("annl", { delay: 40 });
  await expect(page.locator(".suggest-widget .monaco-list-row", { hasText: "annlookup" })).toBeVisible();
  await page.keyboard.press("Enter");
  await app.expectText("select name from people where id = 1");

  await page.getByLabel("Search saved queries").fill("PEOPLE ann");
  await page.getByText("annlookup").first().click();
  await expect(app.activeTab).toHaveText(/annlookup/);
  await app.expectText("select name from people where id = 1");

  await page.getByRole("button", { name: "Delete annlookup" }).click();
  await page.getByRole("button", { name: "Confirm delete" }).click();
  await expect(page.getByRole("button", { name: "Edit annlookup" })).toBeHidden();
});

test("the estimated plan does not run the script", async ({ app }) => {
  await app.newQuery("select * from people where id = 1;\ndelete from people;");
  await app.page.keyboard.press("Control+l");
  await expect(app.main.getByRole("tab", { name: "Plan" })).toHaveAttribute("aria-selected", "true");
  await expect(app.plan(/search\s*people/i)).toBeVisible();
  await app.run("select count(*) as n from people");
  await app.expectRows([["2"]]);
});

test("the plan toggle adds the plan to the next run", async ({ app }) => {
  await app.button("Capture execution plan").click();
  await app.run("select name from people where name = 'Ann'");
  await app.expectRows([["Ann"]]);
  await app.main.getByRole("tab", { name: "Plan" }).click();
  await expect(app.plan(/scan\s*people/i)).toBeVisible();
});
