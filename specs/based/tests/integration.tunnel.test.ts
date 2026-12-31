// Traces: BASED-TUNNEL, BASED-TUNNEL-HOST-KEY
// The SSH server, SSH agent, and SOCKS5 proxy run in this process, so these tests need no other software.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AgentProtocol, Server, utils, type Connection } from "ssh2";
import { createAdapter, type ConnectionConfig } from "@based/core";
import { createTunnel, socksAddress, type Tunnel } from "../../../core/src/db/tunnel";
import { HostKeyError, SqliteHostKeyStore, tunnelAccount } from "../../../core/src/db/tunnelConfig";
import { openDb } from "../../../core/src/storage/db";
import { DEV_DB_AVAILABLE, devConnection, devSecret } from "./_devDb";

const env = process.env;
const dir = mkdtempSync(join(tmpdir(), "based-tunnel-"));
// ssh2 sometimes generates a key that no program can read, about 1 in 230.
function newKey(options?: { passphrase: string; cipher: string; rounds: number }) {
  for (;;) {
    const key = options ? utils.generateKeyPairSync("ed25519", options) : utils.generateKeyPairSync("ed25519");
    if (!(utils.parseKey(key.private, options?.passphrase) instanceof Error)) return key;
  }
}
const hostA = newKey();
const hostB = newKey();
const userKey = newKey({ passphrase: "open", cipher: "aes256-ctr", rounds: 4 });
const agentKey = newKey();
const publicOf = (key: string) => (utils.parseKey(key) as { getPublicSSH(): Buffer }).getPublicSSH();
const rawKey = (key: string) => publicOf(key).toString("base64");

const forwarded: string[] = [];
const sshClients = new Set<Connection>();
const servers: Array<{ close(): unknown }> = [];
const tunnels: Tunnel[] = [];
let ssh = 0, ssh2 = 0, socks = 0, echo = 0;

const listen = (server: { listen(port: number, host: string, cb: () => void): unknown; address(): unknown; close(): unknown }) =>
  new Promise<number>((resolve) => {
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });

/** "db.internal" exists only behind the tunnel. */
const reach = (host: string, port: number) => net.connect(port, host === "db.internal" ? "127.0.0.1" : host);

function sshServer(hostKey: string, keyboard = false) {
  return new Server({ hostKeys: [hostKey] }, (client) => {
    sshClients.add(client);
    client.on("error", () => {}).on("close", () => sshClients.delete(client));
    client.on("authentication", (ctx) => {
      if (keyboard) {
        if (ctx.method !== "keyboard-interactive") return ctx.reject(["keyboard-interactive"]);
        return ctx.prompt([{ prompt: "Password: ", echo: false }], (answers) => (answers[0] === "pw" ? ctx.accept() : ctx.reject()));
      }
      if (ctx.method === "password" && ctx.password === "pw") return ctx.accept();
      if (ctx.method === "publickey" && [userKey, agentKey].some((k) => publicOf(k.public).equals(ctx.key.data))) return ctx.accept();
      ctx.reject(["password", "publickey"]);
    });
    client.on("ready", () =>
      client.on("tcpip", (accept, reject, info) => {
        forwarded.push(`${info.destIP}:${info.destPort}`);
        const target = reach(info.destIP, info.destPort);
        target.once("error", () => reject());
        target.once("connect", () => {
          const channel = accept();
          channel.on("error", () => {});
          target.on("error", () => {});
          channel.pipe(target).pipe(channel);
        });
      }),
    );
  });
}

/** A strict proxy: it wants me/pw, and it answers in small pieces. */
const socksServer = () =>
  net.createServer((s) => {
    s.on("error", () => {});
    let step = 0;
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (step === 0 && buf.length >= 2 + buf[1]!) {
        const offers = buf.subarray(2, 2 + buf[1]!).includes(2);
        buf = Buffer.alloc(0);
        step = 1;
        s.write(Buffer.from([5, offers ? 2 : 255]));
      } else if (step === 1) {
        const ok = buf.toString("latin1") === "\x01\x02me\x02pw";
        buf = Buffer.alloc(0);
        step = 2;
        s.write(Buffer.from([1, ok ? 0 : 1]));
      } else if (step === 2 && buf.length >= 10 && (buf[3] === 1 || buf.length >= 7 + buf[4]!)) {
        const end = buf[3] === 1 ? 8 : 5 + buf[4]!;
        const host = buf[3] === 1 ? buf.subarray(4, 8).join(".") : buf.subarray(5, end).toString();
        const port = buf.readUInt16BE(end);
        s.off("data", onData);
        forwarded.push(`${host}:${port}`);
        const target = reach(host, port);
        target.once("error", () => s.end(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0])));
        target.once("connect", () => {
          // Bun loses what arrives on a client socket before its first listener.
          const early = target.pipe(new PassThrough());
          s.write(Buffer.from([5, 0, 0]));
          setTimeout(() => {
            s.write(Buffer.from([1, 127, 0, 0, 1, 1, 1]));
            s.pipe(target);
            early.pipe(s);
          }, 20);
        });
      }
    };
    s.on("data", onData);
  });

const cfg = (settings: Record<string, unknown>) =>
  ({ id: "t", name: "t", engine: "postgres", authType: "postgres-password", database: "d", settings }) as unknown as ConnectionConfig;
const viaSsh = (extra: Record<string, unknown> = {}) => cfg({ tunnel: "ssh", sshHost: "127.0.0.1", sshPort: String(ssh), sshUser: "me", ...extra });

let hostKeys: SqliteHostKeyStore;
beforeEach(() => {
  forwarded.length = 0;
  hostKeys = new SqliteHostKeyStore(openDb(":memory:"));
  hostKeys.trust("127.0.0.1", ssh, rawKey(hostA.public));
  hostKeys.trust("127.0.0.1", ssh2, rawKey(hostA.public));
});

function tunnel(c: ConnectionConfig, secret: string | null = "pw"): Tunnel {
  const t = createTunnel(c, (account) => (account === tunnelAccount(c) ? secret : null), hostKeys)!;
  tunnels.push(t);
  return t;
}

/** Send `text` to the echo server through the tunnel and return what comes back. */
function roundTrip(t: Tunnel, text = "hello", host = "db.internal", port = echo): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = t.socket();
    let got = "";
    s.on("data", (d) => {
      got += d;
      if (got.length >= text.length) {
        s.destroy();
        resolve(got);
      }
    });
    s.once("error", reject);
    s.once("connect", () => s.write(text));
    s.connect(port, host);
  });
}

const failure = (p: Promise<unknown>) => p.then(() => "no error", (e: Error) => e.message);

beforeAll(async () => {
  echo = await listen(net.createServer((s) => void s.on("error", () => {}).pipe(s)));
  ssh = await listen(sshServer(hostA.private));
  ssh2 = await listen(sshServer(hostA.private, true));
  socks = await listen(socksServer());
});
afterAll(() => {
  for (const t of tunnels) t.close();
  for (const c of sshClients) c.end();
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("BASED-TUNNEL: SSH", () => {
  test("one SSH connection carries several sockets, and the server resolves the name", async () => {
    const t = tunnel(viaSsh());
    const big = "x".repeat(2_000_000);
    const [a, b] = await Promise.all([roundTrip(t, "one"), roundTrip(t, big)]);
    expect([a, b.length, b === big]).toEqual(["one", big.length, true]);
    expect(forwarded).toEqual([`db.internal:${echo}`, `db.internal:${echo}`]);
    expect(sshClients.size).toBe(1);
  });

  test("a private key file with a passphrase signs in; a wrong passphrase says so", async () => {
    const file = join(dir, "id_test");
    writeFileSync(file, userKey.private);
    const c = viaSsh({ sshAuth: "key", sshKeyFile: file });
    expect(await roundTrip(tunnel(c, "open"))).toBe("hello");
    expect(await failure(tunnel(c, "bad").ready())).toMatch(/passphrase|decrypt|integrity/i);
  });

  test("an SSH agent signs in without a stored secret", async () => {
    const path = process.platform === "win32" ? `\\\\.\\pipe\\based-agent-${process.pid}` : join(dir, "agent.sock");
    const key = utils.parseKey(agentKey.private) as ReturnType<typeof utils.parseKey> & { sign(data: Buffer): Buffer };
    const agent = net.createServer((s) => {
      const p = new AgentProtocol(false);
      p.on("identities", (req) => p.getIdentitiesReply(req, [key as never]));
      p.on("sign", (req, _pub, data) => p.signReply(req, key.sign(data)));
      s.on("error", () => {});
      s.pipe(p).pipe(s);
    });
    await new Promise<void>((r) => agent.listen(path, r));
    const before = env.SSH_AUTH_SOCK;
    env.SSH_AUTH_SOCK = path;
    try {
      expect(await roundTrip(tunnel(viaSsh({ sshAuth: "agent" }), null))).toBe("hello");
    } finally {
      if (before == null) delete env.SSH_AUTH_SOCK;
      else env.SSH_AUTH_SOCK = before;
      agent.close();
    }
  });

  test("a server that asks for the password as a question also works", async () => {
    expect(await roundTrip(tunnel(viaSsh({ sshPort: String(ssh2) })))).toBe("hello");
  });

  test("each failure names its own cause", async () => {
    expect(await failure(tunnel(viaSsh(), "wrong").ready())).toBe("The SSH server refused the sign-in for me.");
    expect(await failure(tunnel(viaSsh(), null).ready())).toBe("The SSH tunnel needs a password.");
    expect(await failure(tunnel(viaSsh({ sshPort: "1" })).ready())).toStartWith("The SSH tunnel to 127.0.0.1:1 failed.");
    expect(await failure(roundTrip(tunnel(viaSsh()), "x", "db.internal", 1))).toStartWith("The SSH server could not reach db.internal:1.");
  });

  test("the tunnel connects again after the SSH connection drops", async () => {
    const t = tunnel(viaSsh());
    await roundTrip(t);
    const closed = new Promise((r) => [...sshClients].at(-1)!.once("close", r));
    for (const c of sshClients) c.end();
    await closed;
    await Bun.sleep(50);
    expect(await roundTrip(t)).toBe("hello");
  });
});

describe("BASED-TUNNEL-HOST-KEY", () => {
  const refused = async (t: Tunnel) => {
    const err = await t.ready().then(() => null, (e) => e);
    expect(err).toBeInstanceOf(HostKeyError);
    return (err as HostKeyError).hostKey;
  };

  test("an unknown key stops the connection before the sign-in, and trust lets the same key in", async () => {
    hostKeys = new SqliteHostKeyStore(openDb(":memory:"));
    const c = viaSsh();
    const info = await refused(tunnel(c));
    expect(info).toMatchObject({ host: "127.0.0.1", port: ssh, type: "ssh-ed25519", key: rawKey(hostA.public), known: null });
    expect(info.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    hostKeys.trust(info.host, info.port, info.key);
    expect(await roundTrip(tunnel(c))).toBe("hello");
  });

  test("a changed key stops the connection and shows both fingerprints", async () => {
    hostKeys.trust("127.0.0.1", ssh, rawKey(hostB.public));
    const info = await refused(tunnel(viaSsh()));
    expect(info.known).toMatch(/^SHA256:/);
    expect(info.known).not.toBe(info.fingerprint);
  });

  test("the connection test reports the key, so the form can ask", async () => {
    const { testConnection } = await import("@based/core");
    const c = viaSsh({ host: "db.internal", port: "1", username: "u", tls: "off" });
    const first = await testConnection(c, () => null, { transientTunnelSecret: "pw", hostKeys: new SqliteHostKeyStore(openDb(":memory:")) });
    expect(first).toMatchObject({ ok: false, hostKey: { key: rawKey(hostA.public) } });
    const second = await testConnection(c, () => null, { transientTunnelSecret: "pw", hostKeys });
    expect(second.hostKey).toBeUndefined();
    expect(second.error).toContain("could not reach db.internal:1");
  });
});

describe("BASED-TUNNEL: SOCKS5", () => {
  const viaSocks = (extra: Record<string, unknown> = {}) => cfg({ tunnel: "socks5", socksHost: "127.0.0.1", socksPort: String(socks), socksUser: "me", ...extra });

  test("the proxy gets the sign-in and the host name", async () => {
    expect(await roundTrip(tunnel(viaSocks()))).toBe("hello");
    expect(forwarded).toEqual([`db.internal:${echo}`]);
  });

  test("each failure names its own cause", async () => {
    expect(await failure(roundTrip(tunnel(viaSocks(), "bad")))).toContain("The proxy refused the sign-in for me.");
    expect(await failure(roundTrip(tunnel(viaSocks({ socksUser: "" }))))).toContain("needs a username and a password");
    expect(await failure(roundTrip(tunnel(viaSocks()), "x", "db.internal", 1))).toContain("Connection refused");
    expect(await failure(roundTrip(tunnel(viaSocks({ socksPort: String(echo) }))))).toContain("failed.");
  });

  test("a server that speaks first is heard, also when its words come with the proxy's answer", async () => {
    const greeter = await listen(net.createServer((s) => void s.on("error", () => {}).write("welcome")));
    for (const c of [viaSocks(), viaSsh()]) {
      const s = tunnel(c).socket();
      const heard = new Promise((resolve, reject) => s.once("data", (d) => resolve(String(d))).once("error", reject));
      s.connect(greeter, "db.internal");
      expect(await heard).toBe("welcome");
      s.destroy();
    }
  });

  test("addresses are encoded by kind", () => {
    expect([...socksAddress("10.0.0.7")]).toEqual([1, 10, 0, 0, 7]);
    expect([...socksAddress("fe80::1")]).toEqual([4, 0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    expect([...socksAddress("ab")]).toEqual([3, 2, 97, 98]);
  });

  test("an SSH password never goes to a proxy", () => {
    expect(tunnelAccount(viaSocks())).not.toBe(tunnelAccount(viaSsh()));
  });
});

const modes: Array<[string, () => Record<string, unknown>]> = [
  ["SSH", () => viaSsh().settings],
  ["SOCKS5", () => ({ tunnel: "socks5", socksHost: "127.0.0.1", socksPort: String(socks), socksUser: "me" })],
];

async function first(c: ConnectionConfig, password: string | null, sql: string): Promise<unknown> {
  const adapter = await createAdapter(c, () => password, { transientTunnelSecret: "pw", hostKeys });
  try {
    await adapter.connect();
    const tab = adapter.openSession!();
    let value: unknown;
    const { status } = await tab.execute(sql, (chunk) => {
      if (chunk.type === "rows") value = chunk.rows[0]![0];
      if (chunk.type === "error") value = chunk.message;
    }).completion;
    expect([status, value]).toEqual(["ok", 42]);
    await tab.close();
    return forwarded.length;
  } finally {
    await adapter.disconnect();
  }
}

describe.skipIf(!env.BASED_TEST_PG_HOST)("BASED-TUNNEL: Postgres, with TLS inside the tunnel", () => {
  test.each(modes)("%s", async (_name, settings) => {
    const c = cfg({ host: "db.internal", port: env.BASED_TEST_PG_PORT, username: env.BASED_TEST_PG_USER, tls: env.BASED_TEST_PG_TLS ?? "require", ...settings() });
    expect(await first({ ...c, database: env.BASED_TEST_PG_DB! }, env.BASED_TEST_PG_PASSWORD ?? "", "SELECT 42")).toBeGreaterThanOrEqual(2);
    expect(new Set(forwarded)).toEqual(new Set([`db.internal:${env.BASED_TEST_PG_PORT}`]));
  });
});

describe.skipIf(!env.BASED_TEST_MYSQL_HOST)("BASED-TUNNEL: MySQL, with TLS inside the tunnel", () => {
  test.each(modes)("%s", async (_name, settings) => {
    const c = { ...cfg({ host: "db.internal", port: env.BASED_TEST_MYSQL_PORT, username: env.BASED_TEST_MYSQL_USER, tls: env.BASED_TEST_MYSQL_TLS ?? "require", ...settings() }), engine: "mysql", authType: "mysql-password" };
    expect(await first({ ...c, database: env.BASED_TEST_MYSQL_DB! } as ConnectionConfig, env.BASED_TEST_MYSQL_PASSWORD ?? "", "SELECT 42")).toBeGreaterThanOrEqual(2);
  });
});

describe.skipIf(!DEV_DB_AVAILABLE)("BASED-TUNNEL: SQL Server", () => {
  test.each(modes)("%s", async (_name, settings) => {
    const base = devConnection("tunnel");
    expect(await first({ ...base, settings: { ...base.settings, ...settings() } }, devSecret(), "SELECT 42")).toBeGreaterThanOrEqual(2);
  });
});
