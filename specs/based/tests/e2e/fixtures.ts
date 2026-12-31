import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test as base } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { BUN } from "./setup";

export { expect };

const TOKEN = "e2e";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((done) => s.listen(0, "127.0.0.1", done));
  const { port } = s.address() as AddressInfo;
  await new Promise((done) => s.close(done));
  return port;
}

/** A core server of its own, with an empty data folder. */
export class Core {
  readonly dir = mkdtempSync(join(tmpdir(), "based-e2e-"));
  url = "";
  private port = 0;
  private child?: ChildProcess;

  async start(): Promise<void> {
    this.port ||= await freePort();
    const child = spawn(BUN, [join(import.meta.dirname, "server.ts")], {
      env: { ...process.env, BASED_DATA_DIR: join(this.dir, "data"), BASED_KEYRING_SERVICE: "based-e2e", BASED_PORT: String(this.port), BASED_TOKEN: TOKEN },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    let log = "";
    this.url = await new Promise((done, fail) => {
      const read = (d: Buffer) => {
        const url = /^ready (\S+)/m.exec((log += String(d)))?.[1];
        if (url) done(url);
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.once("exit", (code) => fail(new Error(`core stopped with code ${code}\n${log}`)));
    });
  }

  /** Ends the process at once, as a crash does. */
  async kill(): Promise<void> {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    const gone = new Promise((done) => child.once("exit", done));
    child.kill();
    await gone;
  }

  async stop(): Promise<void> {
    // A saved password outlives the data folder: it is in the credential store of the computer.
    if (this.child?.exitCode === null) {
      for (const kind of ["connections", "embedding-profiles", "ai-profiles"]) {
        for (const { id } of await this.api<{ id: string }[]>(`/api/${kind}`)) await this.api(`/api/${kind}/${id}`, undefined, "DELETE");
      }
    }
    await this.kill();
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  async api<T = unknown>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
    const res = await fetch(this.url + path, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  file(name: string): string {
    return join(this.dir, name);
  }

  /** Makes a SQLite file and returns a function that queries it without based. */
  sqliteFile(name: string, script: string): (sql: string) => unknown[][] {
    const use = <T>(work: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(this.file(name), { timeout: 5000 });
      try {
        return work(db);
      } finally {
        db.close();
      }
    };
    use((db) => db.exec(script));
    return (sql) => use((db) => db.prepare(sql).all().map((row) => Object.values(row)));
  }

  /** A saved SQLite connection with the same name as its file. */
  async sqlite(name: string, script: string, settings: Record<string, unknown> = {}): Promise<(sql: string) => unknown[][]> {
    const query = this.sqliteFile(`${name}.db`, script);
    await this.connection({ name, engine: "sqlite", authType: "sqlite-file", database: "", settings: { path: this.file(`${name}.db`), ...settings } });
    return query;
  }

  connection(input: Record<string, unknown>): Promise<{ id: string }> {
    return this.api("/api/connections", input);
  }

  /** Answers file dialogs as the native shell does. Returns the names that based proposed. */
  async answerDialogs(answer: (request: { kind: string; defaultName?: string }) => string | null): Promise<string[]> {
    const names: string[] = [];
    const res = await fetch(`${this.url}/api/shell/dialogs`, { headers: { authorization: `Bearer ${TOKEN}` } });
    void (async () => {
      let text = "";
      const decoder = new TextDecoder();
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        const lines = (text + decoder.decode(part, { stream: true })).split("\n");
        text = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const request = JSON.parse(line.slice(6));
          if (!request.id) continue;
          names.push(request.defaultName);
          await this.api("/api/shell/dialog-result", { id: request.id, path: answer(request) });
        }
      }
    })().catch(() => {});
    return names;
  }
}

/** PostgreSQL with pgvector in a process of its own (PGlite). It needs no install, and serves one database. */
export async function startPostgres(): Promise<{ input: Record<string, unknown>; stop: () => void }> {
  const port = await freePort();
  const child = spawn(BUN, [join(import.meta.dirname, "../helpers/pgvectorServer.ts"), String(port)], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise((done, fail) => {
    child.stdout.once("data", done);
    child.once("exit", () => fail(new Error("PGlite did not start")));
  });
  return {
    input: {
      name: "pg",
      engine: "postgres",
      authType: "postgres-password",
      database: "postgres",
      secret: "x",
      settings: { host: "127.0.0.1", port: String(port), username: "postgres", tls: "off" },
    },
    stop: () => child.kill(),
  };
}

/** One based window, driven as a user drives it. */
export class App {
  readonly errors: string[] = [];
  readonly main: Locator;
  readonly tree: Locator;
  readonly dialog: Locator;
  readonly editor: Locator;

  constructor(readonly page: Page, readonly core: Core, private readonly window = "w1") {
    page.on("pageerror", (e) => this.errors.push(e.stack ?? e.message));
    this.main = page.getByRole("main");
    this.tree = page.getByRole("tree", { name: "Database objects" });
    this.dialog = page.getByRole("dialog");
    this.editor = this.main.locator(".monaco-editor").first();
  }

  async open(hash = ""): Promise<void> {
    await this.page.goto(`${this.core.url}/#token=${TOKEN}&sid=${this.window}${hash}`);
    await expect(this.page.getByRole("contentinfo")).toBeVisible();
  }

  async pickConnection(name: string): Promise<void> {
    await this.page.getByRole("button", { name: /^(Select a connection|Connection: )/ }).click();
    await this.page.getByRole("option", { name }).click();
  }

  async connect(name: string): Promise<void> {
    if (this.page.url() === "about:blank") await this.open();
    await this.pickConnection(name);
    await this.connected(name);
  }

  async connected(name: string): Promise<void> {
    const bar = this.page.getByRole("contentinfo");
    await expect(bar.getByText("connected", { exact: true })).toBeVisible();
    await expect(bar.getByTitle(name, { exact: true })).toBeVisible();
  }

  object(name: string): Locator {
    return this.tree.locator('[aria-level="2"]').filter({ has: this.page.getByText(name, { exact: true }) });
  }

  group(type: string): Locator {
    return this.tree.locator(`[data-node="group:${type}"]`);
  }

  tab(name: string | RegExp): Locator {
    return this.page.getByRole("tablist", { name: "Open tabs" }).getByRole("tab", { name });
  }

  get activeTab(): Locator {
    return this.page.getByRole("tablist", { name: "Open tabs" }).getByRole("tab", { selected: true });
  }

  /** The close button of the active tab. */
  get closeTab(): Locator {
    return this.page.locator('[role=presentation]:has([role=tab][aria-selected=true])').getByRole("button", { name: /^Close / });
  }

  /** A run gives a tab its name, so tests go to a tab by its place. */
  tabAt(place: number): Locator {
    return this.page.getByRole("tablist", { name: "Open tabs" }).getByRole("tab").nth(place);
  }

  plan(step: RegExp): Locator {
    return this.main.getByRole("application").locator(".react-flow__node").filter({ hasText: step }).first();
  }

  button(name: string | RegExp): Locator {
    return this.main.getByRole("button", { name, exact: typeof name === "string" });
  }

  async newQuery(sql = ""): Promise<void> {
    await this.button("New query tab").click();
    await this.focusEditor();
    // As a paste: typed keys would also close brackets and open completions.
    if (sql) await this.page.keyboard.insertText(sql);
  }

  async focusEditor(): Promise<void> {
    await this.editor.locator(".view-lines").click();
    await expect(this.editor).toHaveClass(/focused/);
  }

  async run(sql: string): Promise<void> {
    await this.newQuery(sql);
    // F5 does nothing while based reconnects.
    await expect(this.button("▶ Run")).toBeEnabled();
    await this.page.keyboard.press("F5");
  }

  /** The editor text. Monaco draws only the lines on screen. */
  async text(): Promise<string> {
    const lines = await this.editor.locator(".view-line").evaluateAll((all) =>
      all
        .map((l) => ({ top: parseFloat((l as HTMLElement).style.top), text: l.textContent ?? "" }))
        .sort((a, b) => a.top - b.top)
        .map((l) => l.text),
    );
    return lines.join("\n").replaceAll("\u00a0", " ");
  }

  async expectText(text: string | RegExp): Promise<void> {
    const check = expect.poll(() => this.text());
    await (typeof text === "string" ? check.toBe(text) : check.toMatch(text));
  }

  /** The rows of the grid on screen, without the row numbers. A NULL reads as "". */
  rows(): Promise<string[][]> {
    return this.main.locator("canvas table[role=grid] tbody tr").evaluateAll((all) =>
      all.map((row) => [...row.querySelectorAll('[role="gridcell"]')].filter((c) => c.getAttribute("aria-colindex") !== "0").map((c) => c.textContent ?? "")),
    );
  }

  async expectRows(rows: string[][]): Promise<void> {
    await expect.poll(() => this.rows()).toEqual(rows);
  }

  /** Columns and rows count from 0. */
  cell(column: number, row: number): Locator {
    return this.main.getByTestId(`glide-cell-${column + 1}-${row}`);
  }

  async openData(table: string): Promise<void> {
    await this.object(table).dblclick();
    await this.main.getByRole("tab", { name: "Data", exact: true }).click();
  }

  async editCell(column: number, row: number, value: string): Promise<void> {
    // The grid drops a key that comes only milliseconds after the last action.
    const selected = (c: number, r: number) => expect(this.cell(c, r)).toHaveAttribute("aria-selected", "true");
    await expect(this.cell(column, row)).toBeAttached();
    await this.clickRow(0, 80);
    await selected(0, 0);
    for (let c = 1; c <= column; c++) {
      await this.page.keyboard.press("ArrowRight");
      await selected(c, 0);
    }
    for (let r = 1; r <= row; r++) {
      await this.page.keyboard.press("ArrowDown");
      await selected(column, r);
    }
    await this.page.keyboard.press("Enter");
    const input = this.page.locator("#portal textarea, #portal input").first();
    await input.fill(value);
    await input.press("Enter");
    await expect(this.cell(column, row)).toHaveText(value);
  }

  /** A field of the connection dialog, whose labels are not tied to their inputs. */
  field(label: string): Locator {
    return this.dialog.locator("div").filter({ has: this.page.locator(":scope > label", { hasText: new RegExp(`^${label}( \\(|$)`) }) }).locator("input, select").first();
  }

  /** The grid is a canvas, so a click needs a place. `x` counts from the left side of the grid. */
  async clickRow(row: number, x: number, button: "left" | "right" = "left"): Promise<void> {
    const box = (await this.main.getByTestId("data-grid-canvas").boundingBox())!;
    await this.page.mouse.click(box.x + x, box.y + 30 + 26 * row + 13, { button });
  }
}

export const test = base.extend<{ core: Core; app: App }>({
  core: async ({}, use) => {
    const core = new Core();
    await core.start();
    await use(core);
    await core.stop();
  },
  app: async ({ page, core }, use) => {
    const app = new App(page, core);
    await use(app);
    expect(app.errors, "errors in the page").toEqual([]);
  },
});
