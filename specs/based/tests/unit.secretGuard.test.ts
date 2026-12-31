// Traces: BASED-SECRET-GUARD
import { describe, expect, test } from "bun:test";
import { isSecretPath } from "../../../scripts/check-secrets";

describe("BASED-SECRET-GUARD: isSecretPath", () => {
  for (const path of [
    ".env",
    ".env.production",
    "core/.env.local",
    "based_rsa_key.p8",
    "based_rsa_key.pub",
    "certs/server.pem",
    "certs/SERVER.KEY",
    "core\\.env",
  ]) {
    test(`refuses ${path}`, () => expect(isSecretPath(path)).toBe(true));
  }

  for (const path of ["core/src/env.ts", "docs/keys.md", "ui/src/lib/keyboard.ts", "scripts/check-secrets.ts", ".envrc"]) {
    test(`accepts ${path}`, () => expect(isSecretPath(path)).toBe(false));
  }
});
