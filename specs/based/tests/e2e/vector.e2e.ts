// Traces: BASED-FAISS-SEARCH, BASED-PGVECTOR-SEARCH, BASED-LANCE-SQL
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";
import type { App } from "./fixtures";
import { expect, startPostgres, test } from "./fixtures";
import { startModelServer } from "./modelServer";

async function search(app: App, text: string): Promise<void> {
  await app.main.getByText("Search rows…").click();
  await app.main.getByLabel("Search query").fill(text);
  await app.main.getByLabel("Search query").press("Enter");
}

test("a FAISS file shows its rows and finds the nearest vectors", async ({ app, core }) => {
  const fixtures = join(import.meta.dirname, "../fixtures/faiss");
  const expected = JSON.parse(readFileSync(join(fixtures, "expected.json"), "utf8"));
  const models = await startModelServer({ embed: () => expected.query });
  try {
    const profile = await core.api<{ id: string }>("/api/embedding-profiles", { name: "words", baseUrl: models.url, model: "e2e" });
    await core.connection({
      name: "vectors",
      engine: "faiss",
      authType: "faiss-file",
      database: "",
      defaultEmbeddingProfileId: profile.id,
      settings: { path: join(fixtures, "flat_l2.faiss") },
    });
    await app.connect("vectors");
    await app.openData("flat_l2");
    await expect(app.cell(0, 0)).toHaveText("0");
    await expect(app.button("Add row")).toBeHidden();
    await search(app, "anything");
    await expect(app.cell(0, 0)).toHaveText("42");
    expect((await app.rows()).slice(0, 5).map((r) => Number(r[0]))).toEqual(expected.flat_l2.ids);
  } finally {
    models.stop();
  }
});

test("pgvector finds rows by meaning and by word", async ({ app, core }) => {
  const words = ["fox", "invoice", "boat"];
  const embed = (text: string) => words.map((w) => (text.includes(w) ? 1 : 0.01));
  const models = await startModelServer({ embed });
  const postgres = await startPostgres();
  try {
    const profile = await core.api<{ id: string }>("/api/embedding-profiles", { name: "words", baseUrl: models.url, model: "e2e" });
    await core.connection({ ...postgres.input, defaultEmbeddingProfileId: profile.id });
    await app.connect("pg");
    const rows = ["The red fox runs", "An invoice for paper", "A boat on the river"].map((t, i) => `(${i + 1}, '${t}', '[${embed(t)}]')`);
    await app.run(`create extension if not exists vector; create table docs(id int primary key, body text, embedding vector(3)); insert into docs values ${rows};`);
    await expect(app.object("public.docs")).toBeVisible();
    // based looks for the pgvector extension at connect.
    await app.connect("pg");
    await app.openData("public.docs");
    await search(app, "invoice");
    await expect(app.cell(1, 0)).toHaveText("An invoice for paper");
    await app.main.getByRole("button", { name: /Search mode/ }).click();
    await app.page.getByRole("menuitem", { name: /Keyword/ }).click();
    await app.main.getByLabel("Search query").fill("river");
    await app.main.getByLabel("Search query").press("Enter");
    await expect(app.cell(1, 0)).toHaveText("A boat on the river");
  } finally {
    models.stop();
    postgres.stop();
  }
});

test("a LanceDB folder answers SQL and shows its rows read-only", async ({ app, core }) => {
  const db = await connect(core.file("lance"));
  await db.createTable("docs", [
    { id: 1, body: "fox", embedding: [1, 0, 0] },
    { id: 2, body: "boat", embedding: [0, 1, 0] },
  ]);
  db.close();
  await core.connection({ name: "lance", engine: "lancedb", authType: "lancedb-local", database: "", uri: core.file("lance") });
  await app.connect("lance");
  await app.run("select id, body from docs order by id desc");
  await app.expectRows([["2", "boat"], ["1", "fox"]]);
  await app.openData("docs");
  await expect(app.cell(1, 0)).toHaveText("fox");
  await expect(app.button("Add row")).toBeHidden();
});
