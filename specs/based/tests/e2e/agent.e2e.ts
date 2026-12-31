// Traces: BASED-AGENT-MUTATION-GATE, BASED-CHAT-UI
import type { App, Core } from "./fixtures";
import { expect, test } from "./fixtures";
import { startModelServer } from "./modelServer";
import type { ToolCall } from "./modelServer";

const PEOPLE = "create table people(id integer primary key, name text); insert into people values (1,'Ann'),(2,'Bo');";

/** The model calls the tool once, then ends with a text. */
async function openChat(app: App, core: Core, call: ToolCall): Promise<{ stop: () => void }> {
  const models = await startModelServer({
    chat: ({ messages, tools }) => {
      if (!tools?.some((t) => t.function.name === call.name)) return "a title";
      return messages.at(-1)!.role === "tool" ? "All done." : call;
    },
  });
  const profile = await core.api<{ id: string }>("/api/ai-profiles", { name: "e2e", kind: "openai-compatible", baseUrl: models.url, model: "e2e" });
  await core.api("/api/ai-profiles/active", { id: profile.id });
  await app.connect("shop");
  await app.page.getByRole("button", { name: "Expand Capi" }).click();
  await app.page.getByLabel("Message Capi").fill("please");
  await app.page.getByLabel("Message Capi").press("Enter");
  return models;
}

test("Capi changes data only after Approve", async ({ app, core }) => {
  const query = await core.sqlite("shop", PEOPLE);
  const models = await openChat(app, core, { name: "run_mutation", args: { sql: "delete from people where id = 2", summary: "Remove Bo" } });
  try {
    await expect(app.page.getByText("Mutation approval", { exact: true })).toBeVisible();
    expect(query("select count(*) from people")).toEqual([[2]]);
    await app.page.getByRole("button", { name: "Approve & run" }).click();
    await expect(app.page.getByRole("paragraph").filter({ hasText: "All done." })).toBeVisible();
    expect(query("select name from people")).toEqual([["Ann"]]);
  } finally {
    models.stop();
  }
});

test("Reject changes nothing", async ({ app, core }) => {
  const query = await core.sqlite("shop", PEOPLE);
  const models = await openChat(app, core, { name: "run_mutation", args: { sql: "delete from people", summary: "Remove all" } });
  try {
    await app.page.getByRole("button", { name: "Reject" }).click();
    await expect(app.page.getByRole("paragraph").filter({ hasText: "All done." })).toBeVisible();
    expect(query("select count(*) from people")).toEqual([[2]]);
  } finally {
    models.stop();
  }
});

test("Capi reads data without a question", async ({ app, core }) => {
  await core.sqlite("shop", PEOPLE);
  const models = await openChat(app, core, { name: "run_query", args: { sql: "select name from people" } });
  try {
    await expect(app.page.getByRole("paragraph").filter({ hasText: "All done." })).toBeVisible();
    await expect(app.page.getByRole("button", { name: /Approve/ })).toBeHidden();
  } finally {
    models.stop();
  }
});
