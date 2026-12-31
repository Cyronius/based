// Traces: BASED-QUERY-PARAMS
export interface ParamEntry {
  text: string;
  kind: "auto" | "text" | "number" | "null";
}

const MAX_NAMES = 200;
const keyFor = (connectionId: string) => `based:params:${connectionId}`;

function read(connectionId: string): Record<string, ParamEntry> {
  try {
    return JSON.parse(localStorage.getItem(keyFor(connectionId)) ?? "{}") as Record<string, ParamEntry>;
  } catch {
    return {};
  }
}

export function recallParam(connectionId: string, name: string): ParamEntry {
  const saved = read(connectionId);
  const key = name.toLowerCase();
  return Object.hasOwn(saved, key) ? saved[key]! : { text: "", kind: "auto" };
}

export function rememberParams(connectionId: string, names: string[], entries: ParamEntry[]): void {
  const all = new Map(Object.entries(read(connectionId)));
  for (const [i, name] of names.entries()) {
    all.delete(name.toLowerCase());
    all.set(name.toLowerCase(), entries[i]!);
  }
  try {
    localStorage.setItem(keyFor(connectionId), JSON.stringify(Object.fromEntries([...all].slice(-MAX_NAMES))));
  } catch {
    // Storage can be full or off; the values are only a convenience.
  }
}

export function forgetParams(connectionId: string): void {
  localStorage.removeItem(keyFor(connectionId));
}
