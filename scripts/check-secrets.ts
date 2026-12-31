// Traces: BASED-SECRET-GUARD. .gitignore covers the same names, but `git add -f` gets past it.
const KEY_FILE = /(\.p8|\.pem|\.key)$|_rsa_key/i;

export function isSecretPath(path: string): boolean {
  const file = path.replace(/\\/g, "/").split("/").pop()!.toLowerCase();
  return file === ".env" || file.startsWith(".env.") || KEY_FILE.test(file);
}

async function gitPaths(args: string[]): Promise<string[]> {
  const proc = Bun.spawn(["git", ...args, "-z"], { stdout: "pipe", stderr: "inherit" });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) throw new Error(`git ${args.join(" ")} failed`);
  return out.split("\0").filter(Boolean);
}

if (import.meta.main) {
  const staged = process.argv.includes("--staged");
  const paths = await gitPaths(staged ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR"] : ["ls-files"]);
  const hits = paths.filter(isSecretPath);
  if (hits.length > 0) {
    console.error(`Keys and env files must not be committed:\n  ${hits.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`No keys or env files in ${paths.length} paths.`);
}
