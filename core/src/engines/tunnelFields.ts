// Traces: BASED-TUNNEL — the same tunnel fields for every engine that talks to a server.
import type { FieldSpec } from "./descriptor";

const ssh = { field: "tunnel", equals: ["ssh"] };
const socks = { field: "tunnel", equals: ["socks5"] };

export const TUNNEL_FIELDS: FieldSpec[] = (
  [
    {
      key: "tunnel",
      label: "Connect through",
      kind: "select",
      default: "none",
      options: [
        { value: "none", label: "Nothing (direct)" },
        { value: "ssh", label: "SSH tunnel" },
        { value: "socks5", label: "SOCKS5 proxy" },
      ],
    },
    { key: "sshHost", label: "SSH host", kind: "text", required: true, visibleWhen: ssh, help: "The database host above is the address that this SSH server sees. Use 127.0.0.1 for a database on the SSH server itself." },
    { key: "sshPort", label: "SSH port", kind: "text", placeholder: "22", visibleWhen: ssh },
    { key: "sshUser", label: "SSH username", kind: "text", required: true, visibleWhen: ssh },
    {
      key: "sshAuth",
      label: "SSH sign-in",
      kind: "select",
      default: "password",
      visibleWhen: ssh,
      options: [
        { value: "password", label: "Password" },
        { value: "key", label: "Private key file" },
        { value: "agent", label: "SSH agent" },
      ],
    },
    { key: "sshKeyFile", label: "Private key", kind: "file", fileKind: "key", required: true, visibleWhen: { field: "sshAuth", equals: ["key"] } },
    { key: "tunnelSecret", label: "SSH password", kind: "password", required: true, visibleWhen: { field: "sshAuth", equals: ["password"] } },
    { key: "tunnelSecret", label: "Key passphrase", kind: "password", visibleWhen: { field: "sshAuth", equals: ["key"] } },
    { key: "socksHost", label: "Proxy host", kind: "text", required: true, visibleWhen: socks },
    { key: "socksPort", label: "Proxy port", kind: "text", placeholder: "1080", visibleWhen: socks },
    { key: "socksUser", label: "Proxy username", kind: "text", visibleWhen: socks },
    { key: "tunnelSecret", label: "Proxy password", kind: "password", visibleWhen: socks },
  ] satisfies FieldSpec[]
).map((f) => ({ ...f, section: "tunnel" as const }));
