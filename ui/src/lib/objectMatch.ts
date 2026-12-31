// Traces: BASED-EXPLORER-FILTER, BASED-GO-TO-OBJECT
import type { DbObject } from "../api/types";

const wordsOf = (name: string) => name.split(/[^\p{L}\p{N}]+|(?<=[\p{Ll}\p{N}])(?=\p{Lu})/u).filter(Boolean);

const termsOf = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

/** Every word of the query occurs in "schema.name", in any order. */
export function matchesFilter(o: Pick<DbObject, "schema" | "name">, query: string): boolean {
  const full = `${o.schema}.${o.name}`.toLowerCase();
  return termsOf(query).every((t) => full.includes(t));
}

/** Lower is better; null is no match. */
function rank(o: DbObject, query: string): number | null {
  const q = query.trim().toLowerCase();
  const name = o.name.toLowerCase();
  const full = `${o.schema}.${name}`.toLowerCase();
  if (name === q || full === q) return 0;
  if (name.startsWith(q)) return 1;
  if (full.startsWith(q)) return 2;
  const words = wordsOf(o.name).map((w) => w.toLowerCase());
  const terms = termsOf(query);
  if (terms.every((t) => words.some((w) => w.startsWith(t)))) return 3;
  if (matchesFilter(o, query)) return 4;
  return words.map((w) => w[0]).join("").startsWith(q) ? 5 : null;
}

/** The best matches first. Without a query, the first objects as they come. */
export function rankObjects(objects: DbObject[], query: string, limit: number): DbObject[] {
  if (!query.trim()) return objects.slice(0, limit);
  return objects
    .flatMap((o) => {
      const r = rank(o, query);
      return r == null ? [] : [{ o, r }];
    })
    .sort((a, b) => a.r - b.r || a.o.name.length - b.o.name.length || a.o.name.localeCompare(b.o.name) || a.o.schema.localeCompare(b.o.schema))
    .slice(0, limit)
    .map((x) => x.o);
}
