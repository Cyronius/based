// Traces: BASED-TUNNEL, BASED-TUNNEL-HOST-KEY
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import type { Duplex } from "node:stream";
import { Client, type ConnectConfig, type ServerHostKeyAlgorithm } from "ssh2";
import { settingStr } from "./connectionSettings";
import type { SecretProvider } from "./entra";
import { HostKeyError, tunnelAccount, type HostKeyStore } from "./tunnelConfig";
import type { ConnectionConfig } from "./types";

/** What stands between based and the database server. `socket()` acts like a plain socket to a driver. */
export interface Tunnel {
  /** Connect the tunnel itself, so that its own errors arrive without a driver's wrapping. */
  ready(): Promise<void>;
  /** An unconnected socket; `connect(port, host)` goes through the tunnel. */
  socket(): net.Socket;
  close(): void;
}

export function fingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

function keyType(key: Buffer): string {
  return key.length > 4 ? key.subarray(4, 4 + key.readUInt32BE(0)).toString("latin1") : "unknown";
}

type Open = (host: string, port: number) => Promise<Duplex>;

/** Real loopback sockets, because the drivers and TLS need one. Each port takes one connection, ours. */
class TunnelSocket extends net.Socket {
  constructor(private readonly open: Open) {
    super();
  }

  // The drivers call connect(port, host).
  override connect(...args: unknown[]): this {
    const [port, host] = args as [number, string];
    void this.dial(Number(port), host).catch((err) => this.destroy(err instanceof Error ? err : new Error(String(err))));
    return this;
  }

  private async dial(port: number, host: string): Promise<void> {
    const far = await this.open(host, port);
    if (this.destroyed) return void far.destroy();
    const server = net.createServer();
    const drop = () => {
      server.close();
      far.destroy();
    };
    this.once("close", () => server.close());
    far.on("error", () => {});
    server.on("connection", (near) => {
      near.on("error", () => {});
      near.pause();
      const join = () => {
        if (near.remotePort !== this.localPort) return void near.destroy();
        server.close();
        near.on("close", () => far.destroy());
        far.on("close", () => near.destroy());
        near.pipe(far).pipe(near);
      };
      if (this.connecting) this.once("connect", join);
      else join();
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    }).catch((err) => {
      drop();
      throw err;
    });
    if (this.destroyed) return drop();
    super.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
  }
}

const LOST = new Error("The SSH connection was lost.");

function forward(client: Client, host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    try {
      client.forwardOut("127.0.0.1", 0, host, port, (err, channel) =>
        err ? reject(new Error(`The SSH server could not reach ${host}:${port}. ${err.message}`)) : resolve(channel),
      );
    } catch {
      // The socket is gone, but its close event has not arrived yet.
      reject(LOST);
    }
  });
}

class SshTunnel implements Tunnel {
  private client: Promise<Client> | null = null;

  constructor(
    private readonly cfg: ConnectionConfig,
    private readonly secret: string | null,
    private readonly hostKeys: HostKeyStore,
  ) {}

  async ready(): Promise<void> {
    await this.ssh();
  }

  socket(): net.Socket {
    return new TunnelSocket(async (host, port) => {
      const client = await this.ssh();
      return forward(client, host, port).catch(async (err) => {
        if (err !== LOST) throw err;
        if ((await this.client?.catch(() => null)) === client) this.client = null;
        return forward(await this.ssh(), host, port);
      });
    });
  }

  close(): void {
    const client = this.client;
    this.client = null;
    client?.then((c) => c.end()).catch(() => {});
  }

  private ssh(): Promise<Client> {
    if (this.client) return this.client;
    const opening = this.connect(() => {
      if (this.client === opening) this.client = null;
    });
    this.client = opening;
    opening.catch(() => {
      if (this.client === opening) this.client = null;
    });
    return opening;
  }

  private async connect(onClosed: () => void): Promise<Client> {
    const host = settingStr(this.cfg, "sshHost");
    const username = settingStr(this.cfg, "sshUser");
    if (!host || !username) throw new Error("The SSH tunnel needs a host and a username.");
    const port = Number(settingStr(this.cfg, "sshPort") ?? 22);
    const known = this.hostKeys.get(host, port);
    let refused: HostKeyError | null = null;
    const auth = this.auth();
    const client = new Client();
    client.on("keyboard-interactive", (_name, _text, _lang, prompts, finish) =>
      // Many servers ask for the password this way; a second question is a code that we do not have.
      finish(prompts.length === 1 && !prompts[0]!.echo && auth.password ? [auth.password] : []),
    );
    client.on("close", onClosed);
    try {
      await new Promise<void>((resolve, reject) => {
        client.once("ready", resolve);
        client.on("error", reject);
        client.once("close", () => reject(new Error("The SSH server closed the connection.")));
        client.connect({
          host,
          port,
          username,
          ...auth,
          readyTimeout: 20_000,
          keepaliveInterval: 15_000,
          keepaliveCountMax: 3,
          // Ask for the key type that we already trust, or a new key type would look like a changed key.
          ...(known ? { algorithms: { serverHostKey: { prepend: sameType(known), append: [], remove: [] } } } : {}),
          hostVerifier: (key: Buffer) => {
            const sent = key.toString("base64");
            if (sent === known) return true;
            refused = new HostKeyError({
              host,
              port,
              type: keyType(key),
              fingerprint: fingerprint(key),
              key: sent,
              known: known ? fingerprint(Buffer.from(known, "base64")) : null,
            });
            return false;
          },
        });
      });
    } catch (err) {
      client.destroy();
      if (refused) throw refused;
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(
        /authentication methods failed/i.test(message)
          ? `The SSH server refused the sign-in for ${username}.`
          : `The SSH tunnel to ${host}:${port} failed. ${message}`,
      );
    }
    return client;
  }

  private auth(): Pick<ConnectConfig, "password" | "tryKeyboard" | "privateKey" | "passphrase" | "agent"> {
    switch (settingStr(this.cfg, "sshAuth") ?? "password") {
      case "agent": {
        const agent = process.env.SSH_AUTH_SOCK || (process.platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : undefined);
        if (!agent) throw new Error("No SSH agent is available: SSH_AUTH_SOCK is not set.");
        return { agent };
      }
      case "key": {
        const file = settingStr(this.cfg, "sshKeyFile");
        if (!file) throw new Error("The SSH tunnel needs a private key file.");
        return { privateKey: readFileSync(file), ...(this.secret ? { passphrase: this.secret } : {}) };
      }
      default:
        if (!this.secret) throw new Error("The SSH tunnel needs a password.");
        return { password: this.secret, tryKeyboard: true };
    }
  }
}

function sameType(known: string): ServerHostKeyAlgorithm[] {
  const type = keyType(Buffer.from(known, "base64"));
  return (type === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256"] : [type]) as ServerHostKeyAlgorithm[];
}

const SOCKS_ERRORS: Record<number, string> = {
  1: "General failure",
  2: "The proxy does not allow this connection",
  3: "Network not reachable",
  4: "Host not reachable",
  5: "Connection refused",
  6: "The connection timed out",
  7: "The proxy does not support this command",
  8: "The proxy does not support this address type",
};

/** The proxy resolves host names, so a name that only its network knows also works. */
export function socksAddress(host: string): Buffer {
  const kind = net.isIP(host);
  if (kind === 4) return Buffer.from([1, ...host.split(".").map(Number)]);
  if (kind === 6) {
    const [head, tail] = new URL(`http://[${host}]`).hostname.slice(1, -1).split("::");
    const words = (part: string | undefined) => (part ? part.split(":").map((w) => parseInt(w, 16)) : []);
    const a = words(head);
    const b = words(tail);
    const all = [...a, ...Array<number>(8 - a.length - b.length).fill(0), ...b];
    return Buffer.from([4, ...all.flatMap((w) => [w >> 8, w & 255])]);
  }
  const name = Buffer.from(host);
  if (name.length > 255) throw new Error("The host name is too long for a SOCKS5 proxy.");
  return Buffer.from([3, name.length, ...name]);
}

class SocksTunnel implements Tunnel {
  private readonly open = new Set<net.Socket>();

  constructor(
    private readonly cfg: ConnectionConfig,
    private readonly secret: string | null,
  ) {}

  async ready(): Promise<void> {}

  socket(): net.Socket {
    return new TunnelSocket((host, port) => this.dial(host, port));
  }

  close(): void {
    for (const s of this.open) s.destroy();
  }

  private async dial(host: string, port: number): Promise<Duplex> {
    const proxyHost = settingStr(this.cfg, "socksHost");
    if (!proxyHost) throw new Error("The SOCKS5 proxy needs a host.");
    const proxyPort = Number(settingStr(this.cfg, "socksPort") ?? 1080);
    const user = settingStr(this.cfg, "socksUser");
    const socket = net.connect(proxyPort, proxyHost);
    this.open.add(socket);
    socket.once("close", () => this.open.delete(socket));
    socket.setTimeout(20_000, () => socket.destroy(new Error("The proxy did not answer.")));
    try {
      socket.write(Buffer.from(user ? [5, 2, 0, 2] : [5, 1, 0]));
      const [version, method] = await take(socket, 2);
      if (version !== 5) throw new Error("The server is not a SOCKS5 proxy.");
      if (method === 2 && user) {
        const name = Buffer.from(user);
        const password = Buffer.from(this.secret ?? "");
        if (name.length > 255 || password.length > 255) throw new Error("The username or password is too long for SOCKS5.");
        socket.write(Buffer.from([1, name.length, ...name, password.length, ...password]));
        if ((await take(socket, 2))[1] !== 0) throw new Error(`The proxy refused the sign-in for ${user}.`);
      } else if (method !== 0) {
        throw new Error("The proxy needs a username and a password.");
      }
      socket.write(Buffer.concat([Buffer.from([5, 1, 0]), socksAddress(host), Buffer.from([port >> 8, port & 255])]));
      const [, reply, , kind] = await take(socket, 4);
      if (reply !== 0) throw new Error(`${host}:${port}: ${SOCKS_ERRORS[reply!] ?? `error ${reply}`}.`);
      await take(socket, (kind === 1 ? 4 : kind === 4 ? 16 : (await take(socket, 1))[0]!) + 2);
      socket.setTimeout(0);
      return socket;
    } catch (err) {
      socket.destroy();
      throw new Error(`The SOCKS5 proxy ${proxyHost}:${proxyPort} failed. ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Read exactly `size` bytes and leave the rest for the driver. */
function take(socket: net.Socket, size: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (fn: () => void) => {
      socket.off("readable", attempt).off("error", fail).off("close", closed);
      fn();
    };
    const fail = (err: Error) => done(() => reject(err));
    const closed = () => done(() => reject(new Error("The proxy closed the connection.")));
    const attempt = () => {
      const data = socket.read(size) as Buffer | null;
      if (data) done(() => (data.length === size ? resolve(data) : reject(new Error("The proxy closed the connection."))));
    };
    socket.on("readable", attempt).on("error", fail).on("close", closed);
    attempt();
  });
}

/** The tunnel that a connection asks for, or null. Nothing connects yet. */
export function createTunnel(cfg: ConnectionConfig, getSecret: SecretProvider, hostKeys: HostKeyStore): Tunnel | null {
  const mode = settingStr(cfg, "tunnel");
  const account = tunnelAccount(cfg);
  const secret = account ? getSecret(account) : null;
  if (mode === "ssh") return new SshTunnel(cfg, secret, hostKeys);
  if (mode === "socks5") return new SocksTunnel(cfg, secret);
  return null;
}
