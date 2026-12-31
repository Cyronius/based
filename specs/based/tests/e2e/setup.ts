import { spawnSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

// npm installs Bun on Windows as a script, which spawn cannot start; `bun run` gives the real path.
const { npm_execpath } = process.env;
export const BUN = npm_execpath && /bun(\.exe)?$/.test(npm_execpath) ? npm_execpath : "bun";

const root = resolve(import.meta.dirname, "../../../..");

function newest(dir: string): number {
  return Math.max(
    0,
    ...readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => statSync(join(f.parentPath, f.name)).mtimeMs),
  );
}

/** The tests drive the built page, so a build older than its source would test the wrong code. */
export default function buildUi(): void {
  const built = statSync(join(root, "ui/dist/index.html"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (built > Math.max(newest("ui/src"), newest("sql/src"))) return;
  const { status, stdout, stderr } = spawnSync(BUN, ["run", "build:ui"], { cwd: root, encoding: "utf8" });
  if (status !== 0) throw new Error(`The UI build failed.\n${stdout}\n${stderr}`);
}
