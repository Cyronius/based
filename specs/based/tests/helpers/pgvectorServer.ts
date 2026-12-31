// A PostgreSQL server with pgvector for the tests, in its own process: it needs no install and no Docker.
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const db = await PGlite.create({ extensions: { vector } });
const port = Number(process.argv[2]);
const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 50 });
await server.start();
console.log("ready");
// Ends with the test process, which holds the other end of stdin.
process.stdin.on("end", () => process.exit(0)).resume();
