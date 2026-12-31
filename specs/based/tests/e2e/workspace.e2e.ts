// Traces: BASED-UI-TABS, BASED-TAB-REOPEN, BASED-UI-FONT-ZOOM, BASED-HELP-DOCS, BASED-UI-SESSION-RESUME, BASED-THEME
import { expect, test } from "./fixtures";

test.beforeEach(async ({ core, app }) => {
  await core.sqlite("shop", "create table people(id integer primary key, name text); insert into people values (1,'Ann');");
  await app.connect("shop");
});

test("closed tabs come back with their text", async ({ app }) => {
  await app.newQuery("select 'keep me'");
  await app.page.keyboard.press("Control+w");
  await expect(app.tabAt(1)).toBeHidden();
  await app.page.keyboard.press("Control+Shift+t");
  await expect(app.tabAt(1)).toBeVisible();
  await app.expectText("select 'keep me'");
});

test("Ctrl+PageDown goes to the next tab, and the tab menu closes the others", async ({ app }) => {
  await app.newQuery("select 'two'");
  await app.newQuery("select 'three'");
  await app.page.keyboard.press("Control+PageDown");
  await expect(app.tabAt(0)).toHaveAttribute("aria-selected", "true");
  await app.page.keyboard.press("Control+PageDown");
  await app.expectText("select 'two'");
  await app.tabAt(1).click({ button: "right" });
  await app.page.getByRole("button", { name: "Close Other Tabs" }).click();
  await expect(app.tabAt(1)).toBeHidden();
  await app.expectText("select 'two'");
});

test("a query runs after a restart of the core, without a new connect", async ({ app, core }) => {
  await app.run("select name from people");
  await app.expectRows([["Ann"]]);
  await core.kill();
  await core.start();
  await app.run("select count(*) as n from people");
  await app.expectRows([["1"]]);
  await app.tabAt(1).click();
  await app.expectRows([["Ann"]]);
});

test("the text size changes with the keyboard and stays", async ({ app }) => {
  const size = () => app.main.evaluate((e) => parseFloat(getComputedStyle(e.querySelector("[role=tab]")!).fontSize));
  const before = await size();
  await app.page.keyboard.press("Control+=");
  await app.page.keyboard.press("Control+=");
  await expect.poll(size).toBeGreaterThan(before);
  const larger = await size();
  await app.page.waitForTimeout(500);
  await app.page.reload();
  await app.connected("shop");
  expect(await size()).toBe(larger);
  await app.page.keyboard.press("Control+0");
  await expect.poll(size).toBe(before);
});

test("the settings change the theme", async ({ app }) => {
  const { page, dialog } = app;
  const background = () => page.evaluate(() => getComputedStyle(document.querySelector("main")!.parentElement!.parentElement!).backgroundColor);
  const before = await background();
  await page.getByRole("button", { name: "Settings" }).click();
  await dialog.getByRole("tab", { name: "Theme" }).click();
  await dialog.getByRole("button", { name: /Blueprint/ }).first().click();
  await expect.poll(background).not.toBe(before);
});

test("Help opens in a tab", async ({ app }) => {
  await app.page.getByRole("button", { name: "Help & keyboard shortcuts" }).click();
  await expect(app.activeTab).toHaveText(/Help/);
  await expect(app.main).toContainText("Ctrl");
});

test("vim mode takes vim keys", async ({ app, core }) => {
  await core.api("/api/settings", { editorKeymap: "vim" });
  await app.page.reload();
  await app.connected("shop");
  await app.button("New query tab").click();
  await app.focusEditor();
  await app.page.keyboard.type("iselect 1");
  await app.page.keyboard.press("Escape");
  await app.page.keyboard.type("0dwx");
  await app.expectText("");
});
