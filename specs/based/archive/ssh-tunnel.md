# SSH tunnels and SOCKS5 proxies

**Status:** complete.

## Problem

Many databases are reachable only through an SSH server or a proxy. based could not use either.

## Change

- `Tunnel` (`core/src/db/tunnel.ts`): SSH with `ssh2`, and a SOCKS5 client.
- The tunnel connects before the database driver starts, so SSH errors arrive without the driver's text.
- `tunnelFields.ts` holds the form fields that server engines share.
- A new table `ssh_host_keys` holds the keys that the user trusted.
- `visibleWhen` now needs the controlling field to be visible too, and reads that field's default.
- The bundler skips two optional native parts of `ssh2`.

## Spec impact

- **New:** `BASED-TUNNEL`, `BASED-TUNNEL-HOST-KEY`.

## Not included

- `~/.ssh/config`, `~/.ssh/known_hosts`, jump hosts, and one-time codes.
- Snowflake. Its driver has its own proxy settings.

## Known limit

OpenSSH on Windows fails to forward to `localhost` when the database listens only on IPv4. The form
advises 127.0.0.1.
