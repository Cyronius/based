// One core server for one e2e test. Playwright runs on Node, and core needs Bun.
import { resolve } from "node:path";
import { startServer } from "@based/core";

const server = startServer({
  port: Number(process.env.BASED_PORT ?? 0),
  token: process.env.BASED_TOKEN,
  staticDir: resolve(import.meta.dir, "../../../../ui/dist"),
});
console.log(`ready ${server.url}`);
// Ends with the test process, which holds the other end of stdin.
process.stdin.on("end", () => process.exit(0)).resume();
