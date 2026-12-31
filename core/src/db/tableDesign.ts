// Traces: BASED-TABLE-DESIGN
// From a table as it is and a table as the user wants it to the SQL that makes the change. Pure text: no database access.
import { lex, nameOf, type DialectId } from "@based/sql";
import { joinText, mentions, readCreateTable, readForeignKey, readPlainIndex, type ColumnPart, type ColumnText, type TableItem } from "./createTable";
import type { SqlDialect } from "./dialect";
import type { DesignColumn, DesignForeignKey, DesignIndex, ScriptTableColumn, TableDesign, TableDetails, TableForeignKey, TableIndex } from "./types";

const TEXT_TYPE = /char|text|clob|enum|\bset\b/i;
/** Values that need no brackets after DEFAULT. */
const PLAIN_DEFAULT = /^(?:[+-]?[\d.]+(?:e[+-]?\d+)?|[xnb]?'(?:[^'\\]|''|\\.)*'|0x[\da-f]+|null|true|false|current_(?:timestamp|date|time)(?:\(\d*\))?|(?:now|localtimestamp|localtime)(?:\(\d*\))?|\(.*\))$/is;

interface Diff {
  dropped: DesignColumn[];
  added: DesignColumn[];
  kept: Array<{ was: DesignColumn; now: DesignColumn }>;
  pkChanged: boolean;
  dropIndexes: DesignIndex[];
  addIndexes: DesignIndex[];
  dropKeys: DesignForeignKey[];
  addKeys: DesignForeignKey[];
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const indexShape = (i: DesignIndex) => [i.name, i.unique, i.columns.map((c) => [c.column, c.descending])];
const keyShape = (k: DesignForeignKey) => [k.name, k.columns, k.refSchema, k.refTable, k.refColumns, k.onDelete, k.onUpdate];

function compare<T extends { id: string }>(before: T[], after: T[], shape: (item: T) => unknown): { dropped: T[]; added: T[] } {
  const same = (item: T, others: T[]) => others.some((o) => o.id === item.id && sameJson(shape(o), shape(item)));
  return { dropped: before.filter((b) => !same(b, after)), added: after.filter((a) => !same(a, before)) };
}

/** A key column can never hold NULL, whatever the box says. */
const nullable = (c: DesignColumn, d: TableDesign) => c.nullable && !d.primaryKey.includes(c.id);

export function designProblem(d: TableDesign, dialect: DialectId): string | null {
  if (!d.name.trim()) return "Give the table a name.";
  if (d.columns.length === 0) return "A table needs a column.";
  const seen = new Set<string>();
  for (const c of d.columns) {
    if (!c.name.trim()) return "Give each column a name.";
    const key = c.name.toLowerCase();
    if (seen.has(key)) return `Two columns have the name ${c.name}.`;
    seen.add(key);
    if (!c.type.trim() && !c.computed && dialect !== "sqlite") return `Choose a type for ${c.name}.`;
  }
  for (const i of d.indexes) {
    if (!i.name.trim()) return "Give each index a name.";
    if (!i.locked && i.columns.length === 0) return `Choose a column for the index ${i.name}.`;
  }
  for (const k of d.foreignKeys) {
    if (!k.refTable || k.columns.length === 0 || k.columns.includes("")) return "Choose a column and a table for each foreign key.";
    if (k.refColumns.length > 0 ? k.refColumns.length !== k.columns.length || k.refColumns.some((c) => !c) : k.keep == null) return `Choose a column in ${k.refTable} for the foreign key.`;
  }
  return null;
}

/** The script, or "" when nothing changed. Throws a sentence for the user when the engine cannot do the change. */
export function designSql(before: TableDesign | null, after: TableDesign, dialect: SqlDialect): string {
  const problem = designProblem(after, dialect.id);
  if (problem) throw new Error(problem);
  const w = new Writer(dialect, before, after);
  const statements = before ? w.alter() : w.create();
  if (statements.length <= 1) return statements.join("\n");
  const body = statements.join("\n");
  if (dialect.id === "tsql") return `SET XACT_ABORT ON;\nBEGIN TRANSACTION;\n${body}\nCOMMIT;`;
  if (dialect.id === "mysql") return `-- MySQL commits each statement by itself.\n${body}`;
  return dialect.id === "sqlite" && w.rebuilds ? body : `BEGIN;\n${body}\nCOMMIT;`;
}

class Writer {
  rebuilds = false;
  private readonly q: (name: string) => string;
  private readonly target: string;

  constructor(
    private readonly dialect: SqlDialect,
    private readonly old: TableDesign | null,
    private readonly after: TableDesign,
  ) {
    this.q = (name) => dialect.escapeIdent(name);
    this.target = dialect.qualified((old ?? after).schema, (old ?? after).name);
  }

  /** Only the alter paths read it. */
  private get before(): TableDesign {
    return this.old!;
  }

  private nameOfId(id: string): string {
    return (this.after.columns.find((c) => c.id === id) ?? this.old?.columns.find((c) => c.id === id))?.name ?? id;
  }
  private list(ids: string[]): string {
    return ids.map((id) => this.q(this.nameOfId(id))).join(", ");
  }
  private defaultText(value: string): string {
    const text = value.trim();
    return (this.dialect.id === "sqlite" || this.dialect.id === "mysql") && !PLAIN_DEFAULT.test(text) ? `(${text})` : text;
  }
  private defaultName(c: DesignColumn): string {
    return c.defaultName || `DF_${this.after.name}_${c.name}`;
  }

  /** The whole definition of a new column, and of a changed one on MySQL. */
  private column(c: DesignColumn): string {
    const id = this.dialect.id;
    const fallback = c.default.trim() ? `DEFAULT ${this.defaultText(c.default)}` : "";
    const required = nullable(c, this.after) ? "" : "NOT NULL";
    const type = c.type.trim();
    const parts =
      id === "tsql"
        ? [type, c.identity ? "IDENTITY(1,1)" : "", required || "NULL", fallback && `CONSTRAINT ${this.q(this.defaultName(c))} ${fallback}`]
        : id === "postgres"
          ? [type, c.identity ? "GENERATED BY DEFAULT AS IDENTITY" : "", required, fallback]
          : id === "mysql"
            ? [type, TEXT_TYPE.test(type) ? (c.textKeep ?? "") : "", required || "NULL", fallback, c.identity ? "AUTO_INCREMENT" : "", c.keep ?? ""]
            : [type, c.identity ? "PRIMARY KEY AUTOINCREMENT" : "", required, fallback];
    return [this.q(c.name), ...parts].filter(Boolean).join(" ");
  }

  private foreignKey(k: DesignForeignKey): string {
    const rule = (event: string, action: string) => (action && action !== "NO_ACTION" ? ` ON ${event} ${action.replaceAll("_", " ")}` : "");
    const refs = k.refColumns.length > 0 ? ` (${k.refColumns.map(this.q).join(", ")})` : "";
    return `${k.name ? `CONSTRAINT ${this.q(k.name)} ` : ""}FOREIGN KEY (${this.list(k.columns)}) REFERENCES ${this.dialect.qualified(k.refSchema, k.refTable)}${refs}${rule("DELETE", k.onDelete)}${rule("UPDATE", k.onUpdate)}`;
  }

  private primaryKey(): string {
    const { primaryKey, primaryKeyName, primaryKeyKeep, name } = this.after;
    const label = primaryKeyName ?? (this.dialect.id === "tsql" ? `PK_${name}` : null);
    return `${label && this.dialect.id !== "mysql" ? `CONSTRAINT ${this.q(label)} ` : ""}PRIMARY KEY ${primaryKeyKeep ? `${primaryKeyKeep} ` : ""}(${this.list(primaryKey)})`;
  }

  private createIndex(i: DesignIndex, target = this.target): string {
    const columns = i.columns.map((c) => `${this.q(this.nameOfId(c.column))}${c.descending ? " DESC" : ""}`).join(", ");
    return `CREATE ${i.unique ? "UNIQUE " : ""}${i.keep ? `${i.keep} ` : ""}INDEX ${this.q(i.name)} ON ${target} (${columns});`;
  }

  private dropIndex(i: DesignIndex): string {
    if (i.constraint) return `ALTER TABLE ${this.target} DROP CONSTRAINT ${this.q(i.was ?? i.name)};`;
    const name = this.q(i.was ?? i.name);
    if (this.dialect.id === "postgres") return `DROP INDEX ${this.dialect.qualified(this.before.schema, i.was ?? i.name)};`;
    return `DROP INDEX ${name}${this.dialect.id === "sqlite" ? "" : ` ON ${this.target}`};`;
  }

  create(): string[] {
    const { columns, primaryKey, foreignKeys, indexes } = this.after;
    const single = this.dialect.id === "sqlite" && columns.some((c) => c.identity);
    this.checkSqliteIdentity(columns.find((c) => c.identity));
    const lines = [...columns.map((c) => this.column(c)), ...(primaryKey.length > 0 && !single ? [this.primaryKey()] : []), ...foreignKeys.map((k) => this.foreignKey(k))];
    return [`CREATE TABLE ${this.target} (\n  ${lines.join(",\n  ")}\n);`, ...indexes.map((i) => this.createIndex(i))];
  }

  private diff(): Diff {
    const { before, after } = this;
    const indexes = compare(before.indexes, after.indexes, indexShape);
    const keys = compare(before.foreignKeys, after.foreignKeys, keyShape);
    return {
      dropped: before.columns.filter((b) => !after.columns.some((c) => c.id === b.id)),
      added: after.columns.filter((c) => !before.columns.some((b) => b.id === c.id)),
      kept: before.columns.flatMap((was) => {
        const now = after.columns.find((c) => c.id === was.id);
        return now ? [{ was, now }] : [];
      }),
      pkChanged: !sameJson(before.primaryKey, after.primaryKey),
      dropIndexes: indexes.dropped,
      addIndexes: indexes.added,
      dropKeys: keys.dropped,
      addKeys: keys.added,
    };
  }

  /** Has more than its name changed? */
  private changed({ was, now }: { was: DesignColumn; now: DesignColumn }): { type: boolean; nulls: boolean; default: boolean; identity: boolean; any: boolean } {
    const c = {
      type: was.type.trim() !== now.type.trim(),
      nulls: nullable(was, this.before) !== nullable(now, this.after),
      default: was.default.trim() !== now.default.trim(),
      identity: was.identity !== now.identity,
    };
    return { ...c, any: c.type || c.nulls || c.default || c.identity };
  }

  alter(): string[] {
    const d = this.diff();
    switch (this.dialect.id) {
      case "tsql":
        return this.alterTsql(d);
      case "postgres":
        return this.alterPostgres(d);
      case "mysql":
        return this.alterMysql(d);
      case "sqlite":
        return this.alterSqlite(d);
      default:
        throw new Error("based cannot change a table on this engine.");
    }
  }

  private alterTsql(d: Diff): string[] {
    const t = `ALTER TABLE ${this.target}`;
    const text = (s: string) => `N'${s.replaceAll("'", "''")}'`;
    const { before, after } = this;
    const out: string[] = [];
    // SQL Server refuses a new type while a key or an index uses the column, except for a longer text.
    const blocked = new Set(d.kept.filter((k) => (this.changed(k).type || this.changed(k).nulls) && !widens(k.was, k.now)).map((k) => k.was.id));
    const again = after.indexes.filter((i) => !i.locked && i.columns.some((c) => blocked.has(c.column)) && !d.addIndexes.includes(i));
    const againKeys = after.foreignKeys.filter((k) => k.columns.some((c) => blocked.has(c)) && !d.addKeys.includes(k));
    const pkAgain = before.primaryKey.length > 0 && (d.pkChanged || before.primaryKey.some((c) => blocked.has(c)));

    for (const k of [...d.dropKeys, ...againKeys]) out.push(`${t} DROP CONSTRAINT ${this.q(k.was ?? k.name)};`);
    for (const i of [...d.dropIndexes, ...again]) out.push(this.dropIndex(i));
    if (pkAgain) out.push(`${t} DROP CONSTRAINT ${this.q(before.primaryKeyName!)};`);
    for (const c of d.dropped) {
      if (c.default) out.push(`${t} DROP CONSTRAINT ${this.q(this.defaultName(c))};`);
      out.push(`${t} DROP COLUMN ${this.q(c.name)};`);
    }
    for (const k of d.kept) {
      const { was, now } = k;
      const c = this.changed(k);
      if (c.identity) throw new Error(`SQL Server cannot add or remove the auto number of the existing column ${was.name}.`);
      const newDefault = c.default || c.type || c.nulls;
      if (was.default && newDefault) out.push(`${t} DROP CONSTRAINT ${this.q(this.defaultName(was))};`);
      if (was.name !== now.name) out.push(`EXEC sp_rename ${text(`${this.target}.${this.q(was.name)}`)}, ${text(now.name)}, 'COLUMN';`);
      if (c.type || c.nulls) out.push(`${t} ALTER COLUMN ${[this.q(now.name), now.type.trim(), TEXT_TYPE.test(now.type) ? (now.textKeep ?? "") : "", nullable(now, after) ? "NULL" : "NOT NULL"].filter(Boolean).join(" ")};`);
      if (now.default.trim() && newDefault) out.push(`${t} ADD CONSTRAINT ${this.q(this.defaultName(now))} DEFAULT ${now.default.trim()} FOR ${this.q(now.name)};`);
    }
    for (const c of d.added) out.push(`${t} ADD ${this.column(c)};`);
    if (after.primaryKey.length > 0 && (d.pkChanged || pkAgain)) out.push(`${t} ADD ${this.primaryKey()};`);
    for (const i of [...d.addIndexes, ...again]) out.push(this.createIndex(i));
    for (const k of [...d.addKeys, ...againKeys]) out.push(`${t} ADD ${this.foreignKey(k)};`);
    if (before.name !== after.name) out.push(`EXEC sp_rename ${text(this.target)}, ${text(after.name)};`);
    return out;
  }

  private alterPostgres(d: Diff): string[] {
    const t = `ALTER TABLE ${this.target}`;
    const { before, after } = this;
    const out: string[] = [];
    for (const k of d.dropKeys) out.push(`${t} DROP CONSTRAINT ${this.q(k.was ?? k.name)};`);
    for (const i of d.dropIndexes) out.push(this.dropIndex(i));
    if (d.pkChanged && before.primaryKey.length > 0) out.push(`${t} DROP CONSTRAINT ${this.q(before.primaryKeyName!)};`);
    for (const c of d.dropped) out.push(`${t} DROP COLUMN ${this.q(c.name)};`);
    for (const k of d.kept) {
      const { was, now } = k;
      const c = this.changed(k);
      const column = `${t} ALTER COLUMN ${this.q(now.name)}`;
      if (was.name !== now.name) out.push(`${t} RENAME COLUMN ${this.q(was.name)} TO ${this.q(now.name)};`);
      if (c.identity && was.identity) out.push(`${column} DROP ${was.keep === "serial" ? "DEFAULT" : "IDENTITY"};`);
      if (was.default && (c.default || c.type)) out.push(`${column} DROP DEFAULT;`);
      if (c.type) out.push(`${column} TYPE ${now.type.trim()}${TEXT_TYPE.test(now.type) && now.textKeep ? ` ${now.textKeep}` : ""} USING ${this.q(now.name)}::${now.type.trim()};`);
      if (c.nulls) out.push(`${column} ${nullable(now, after) ? "DROP" : "SET"} NOT NULL;`);
      if (now.default.trim() && (c.default || c.type)) out.push(`${column} SET DEFAULT ${now.default.trim()};`);
      if (c.identity && now.identity) {
        if (nullable(now, after)) throw new Error(`An auto number column cannot allow NULL: ${now.name}.`);
        out.push(`${column} ADD GENERATED BY DEFAULT AS IDENTITY;`);
        out.push(`SELECT setval(pg_get_serial_sequence('${this.target.replaceAll("'", "''")}', '${now.name.replaceAll("'", "''")}'), coalesce(max(${this.q(now.name)}), 0) + 1, false) FROM ${this.target};`);
      }
    }
    for (const c of d.added) out.push(`${t} ADD COLUMN ${this.column(c)};`);
    if (d.pkChanged && after.primaryKey.length > 0) out.push(`${t} ADD ${this.primaryKey()};`);
    for (const i of d.addIndexes) out.push(this.createIndex(i));
    for (const k of d.addKeys) out.push(`${t} ADD ${this.foreignKey(k)};`);
    if (before.name !== after.name) out.push(`${t} RENAME TO ${this.q(after.name)};`);
    return out;
  }

  /** One ALTER TABLE: an AUTO_INCREMENT column and its key can only change together. */
  private alterMysql(d: Diff): string[] {
    const { before, after } = this;
    const drops = d.dropKeys.map((k) => `DROP FOREIGN KEY ${this.q(k.was ?? k.name)}`);
    const parts: string[] = d.dropIndexes.map((i) => `DROP INDEX ${this.q(i.was ?? i.name)}`);
    if (d.pkChanged && before.primaryKey.length > 0) parts.push("DROP PRIMARY KEY");
    for (const c of d.dropped) parts.push(`DROP COLUMN ${this.q(c.name)}`);
    for (const k of d.kept) {
      if (this.changed(k).any) parts.push(`CHANGE COLUMN ${this.q(k.was.name)} ${this.column({ ...k.now, keep: renameIn(k.now.keep ?? "", k.was.name, this.q(k.now.name)) })}`);
      else if (k.was.name !== k.now.name) parts.push(`RENAME COLUMN ${this.q(k.was.name)} TO ${this.q(k.now.name)}`);
    }
    for (const c of d.added) parts.push(`ADD COLUMN ${this.column(c)}`);
    if (d.pkChanged && after.primaryKey.length > 0) parts.push(`ADD ${this.primaryKey()}`);
    for (const i of d.addIndexes) parts.push(`ADD ${i.unique ? "UNIQUE " : ""}INDEX ${this.q(i.name)} (${i.columns.map((c) => `${this.q(this.nameOfId(c.column))}${c.descending ? " DESC" : ""}`).join(", ")})`);
    for (const k of d.addKeys) parts.push(`ADD ${this.foreignKey(k)}`);
    if (before.name !== after.name) parts.push(`RENAME TO ${this.dialect.qualified(after.schema, after.name)}`);
    return [drops, parts].filter((p) => p.length > 0).map((p) => `ALTER TABLE ${this.target}${p.length > 1 ? "\n  " : " "}${p.join(",\n  ")};`);
  }

  private checkSqliteIdentity(c: DesignColumn | undefined): void {
    if (this.dialect.id !== "sqlite" || !c) return;
    if (!sameJson(this.after.primaryKey, [c.id])) throw new Error(`On SQLite an auto number column must be the only key column: ${c.name}.`);
    if (!/^integer$/i.test(c.type.trim())) throw new Error(`On SQLite an auto number column must have the type INTEGER: ${c.name}.`);
  }

  private alterSqlite(d: Diff): string[] {
    const { before, after } = this;
    if (!before.source) throw new Error("based cannot read the text of this table.");
    const table = readCreateTable(before.source.table, "sqlite");
    const itemOf = (c: DesignColumn) => table.items.find((i) => i.column?.name === c.name);
    const used = (c: DesignColumn) => table.items.some((i) => (i === itemOf(c) ? i.column!.parts.some((p) => /^(primary|unique|references)$/.test(p.kind)) : mentions(i.text, c.name, "sqlite")));
    this.checkSqliteIdentity(after.columns.find((c) => c.identity));
    this.rebuilds =
      d.pkChanged ||
      d.dropKeys.length > 0 ||
      d.addKeys.length > 0 ||
      d.kept.some((k) => this.changed(k).any) ||
      d.dropped.some(used) ||
      // ALTER TABLE ADD takes only a constant here.
      d.added.some((c) => c.default.trim() !== "" && (/^current_/i.test(c.default.trim()) || /^\(/.test(this.defaultText(c.default))));

    const out = d.dropIndexes.map((i) => this.dropIndex(i));
    if (this.rebuilds) out.push(...this.rebuildSqlite(d, table.items, table.tail));
    else {
      for (const c of d.dropped) out.push(`ALTER TABLE ${this.target} DROP COLUMN ${this.q(c.name)};`);
      for (const c of d.added) out.push(`ALTER TABLE ${this.target} ADD COLUMN ${this.column(c)};`);
    }
    for (const { was, now } of d.kept) if (was.name !== now.name) out.push(`ALTER TABLE ${this.target} RENAME COLUMN ${this.q(was.name)} TO ${this.q(now.name)};`);
    for (const i of d.addIndexes) out.push(this.createIndex(i));
    if (before.name !== after.name) out.push(`ALTER TABLE ${this.target} RENAME TO ${this.q(after.name)};`);
    if (!this.rebuilds) return out;
    // SQLite ignores foreign_keys inside a transaction, so it stands outside.
    return ["-- SQLite cannot change this in place: the script copies the rows to a new table.", "PRAGMA foreign_keys = OFF;", "BEGIN;", ...out, "PRAGMA foreign_key_check;", "COMMIT;", ...(before.source.foreignKeys ? ["PRAGMA foreign_keys = ON;"] : [])];
  }

  /** The new table has the old column names; the renames follow, so that SQLite also corrects triggers and views. */
  private rebuildSqlite(d: Diff, items: TableItem[], tail: string): string[] {
    const { before, after } = this;
    const old = (id: string) => (before.columns.find((c) => c.id === id) ?? after.columns.find((c) => c.id === id))!.name;
    const identity = after.columns.find((c) => c.identity);
    const keysChanged = d.dropKeys.length > 0 || d.addKeys.length > 0;
    const lines: string[] = [];
    for (const item of items) {
      if (item.column) {
        const was = before.columns.find((c) => c.name === item.column!.name);
        const now = after.columns.find((c) => c.id === was?.id);
        if (was && !now) continue;
        lines.push(was && now ? this.sqliteColumn(item.column, item.text, was, now, d, keysChanged) : item.text);
      } else {
        if ((item.kind === "primary" && d.pkChanged) || (item.kind === "foreign" && keysChanged)) continue;
        const gone = d.dropped.find((c) => mentions(item.text, c.name, "sqlite"));
        if (gone) throw new Error(`The rule "${item.text}" uses the column ${gone.name}, so based cannot remove it.`);
        lines.push(item.text);
      }
    }
    const added = d.added.map((c) => this.column(c));
    const constraints = lines.findIndex((l) => /^(constraint|primary|unique|foreign|check)\b/i.test(l) && items.some((i) => !i.column && i.text === l));
    lines.splice(constraints < 0 ? lines.length : constraints, 0, ...added);
    if (d.pkChanged && after.primaryKey.length > 0 && !identity) lines.push(`PRIMARY KEY (${after.primaryKey.map((id) => this.q(old(id))).join(", ")})`);
    if (keysChanged) {
      for (const k of after.foreignKeys) {
        const same = before.foreignKeys.find((b) => b.id === k.id && sameJson(keyShape(b), keyShape(k)));
        const columns = k.columns.map((id) => this.q(old(id))).join(", ");
        lines.push(same?.keep ? (/^references/i.test(same.keep) ? `FOREIGN KEY (${columns}) ${same.keep}` : same.keep) : this.foreignKey(k).replace(/FOREIGN KEY \(.*?\) REFERENCES/s, () => `FOREIGN KEY (${columns}) REFERENCES`));
      }
    }

    const temporary = this.q(`based_new_${before.name}`);
    const copied = d.kept.filter((k) => !k.was.computed).map((k) => this.q(k.was.name)).join(", ");
    const hadIdentity = before.columns.some((c) => c.identity);
    const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;
    const droppedIndexes = new Set(d.dropIndexes.map((i) => i.was ?? i.name));
    return [
      `CREATE TABLE ${temporary} (\n  ${joinText(lines, ",\n  ")}\n)${tail ? ` ${tail}` : ""};`,
      `INSERT INTO ${temporary} (${copied}) SELECT ${copied} FROM ${this.target};`,
      ...(identity && hadIdentity ? [`DELETE FROM sqlite_sequence WHERE name = ${literal(`based_new_${before.name}`)};`, `INSERT INTO sqlite_sequence (name, seq) SELECT ${literal(`based_new_${before.name}`)}, seq FROM sqlite_sequence WHERE name = ${literal(before.name)};`] : []),
      `DROP TABLE ${this.target};`,
      // Without this, the rename fails when a view uses the table.
      "PRAGMA legacy_alter_table = ON;",
      `ALTER TABLE ${temporary} RENAME TO ${this.q(before.name)};`,
      "PRAGMA legacy_alter_table = OFF;",
      ...before.source!.others.filter((o) => !droppedIndexes.has(o.name)).map((o) => `${o.sql.replace(/;\s*$/, "")};`),
    ];
  }

  private sqliteColumn(text: ColumnText, whole: string, was: DesignColumn, now: DesignColumn, d: Diff, keysChanged: boolean): string {
    const c = this.changed({ was, now });
    const hasKey = text.parts.some((p) => p.kind === "primary");
    const hasReference = text.parts.some((p) => p.kind === "references");
    const identityHere = now.identity && (d.pkChanged || c.identity);
    if (!c.any && !(d.pkChanged && hasKey) && !(keysChanged && hasReference) && !identityHere) return whole;
    const drop = (kind: ColumnPart["kind"]) => {
      parts = parts.filter((p) => p.kind !== kind);
    };
    let parts = [...text.parts];
    if (d.pkChanged || c.identity) drop("primary");
    if (keysChanged) drop("references");
    if (c.nulls) {
      drop("notnull");
      drop("null");
      if (!nullable(now, this.after) && now.nullable === false) parts.unshift({ kind: "notnull", text: "NOT NULL" });
    }
    if (c.default) {
      drop("default");
      if (now.default.trim()) parts.push({ kind: "default", text: `DEFAULT ${this.defaultText(now.default)}` });
    }
    if (now.identity && (d.pkChanged || c.identity)) parts.unshift({ kind: "primary", text: "PRIMARY KEY AUTOINCREMENT" });
    else if (c.identity && !d.pkChanged) parts.unshift({ kind: "primary", text: "PRIMARY KEY" });
    return joinText([this.q(text.name), now.type.trim(), ...parts.map((p) => p.text)], " ");
  }
}

function widens(was: DesignColumn, now: DesignColumn): boolean {
  const read = (type: string) => /^(n?varchar|varbinary)\((\d+|max)\)$/i.exec(type.trim());
  const [a, b] = [read(was.type), read(now.type)];
  if (!a || !b || was.nullable !== now.nullable || a[1]!.toLowerCase() !== b[1]!.toLowerCase()) return false;
  return !/max/i.test(a[2]!) && !/max/i.test(b[2]!) && Number(b[2]) >= Number(a[2]);
}

function renameIn(text: string, from: string, to: string): string {
  return lex(text, "mysql").map((t) => (t.kind === "ident" && nameOf(t) === from ? to : t.text)).join("");
}

/** The form's view of a SQLite table, read from its own text. */
export function sqliteDesign(name: string, source: NonNullable<TableDesign["source"]>, indexes: DesignIndex[]): TableDesign {
  const { items } = readCreateTable(source.table, "sqlite");
  const columns = items.flatMap((i) => (i.column ? [i.column] : []));
  const id = (column: string) => `c:${columns.find((c) => c.name.toLowerCase() === column.toLowerCase())?.name ?? column}`;
  const part = (c: ColumnText, kind: ColumnPart["kind"]) => c.parts.find((p) => p.kind === kind)?.text;
  const inline = columns.find((c) => part(c, "primary"));
  const primary = items.find((i) => i.kind === "primary");
  const primaryKey = inline ? [id(inline.name)] : primary ? keyColumns(primary.text).map(id) : [];
  const keys = items.flatMap((i): Array<{ text: string; column?: string }> => (i.kind === "foreign" ? [{ text: i.text }] : i.column && part(i.column, "references") ? [{ text: part(i.column, "references")!, column: i.column.name }] : []));
  return {
    schema: "",
    name,
    columns: columns.map((c) => ({
      id: id(c.name),
      was: c.name,
      name: c.name,
      type: c.type,
      nullable: !part(c, "notnull"),
      default: (part(c, "default") ?? "").replace(/^.*?default\s*/is, ""),
      identity: /autoincrement/i.test(part(c, "primary") ?? ""),
      computed: part(c, "generated") ?? null,
    })),
    primaryKey,
    primaryKeyName: null,
    indexes,
    foreignKeys: keys.map(({ text, column }, n) => {
      const k = readForeignKey(text, "sqlite", column);
      return { id: `f:${n}`, was: k.name || null, name: k.name, columns: k.columns.map(id), refSchema: "", refTable: k.refTable, refColumns: k.refColumns, onDelete: k.onDelete, onUpdate: k.onUpdate, keep: text };
    }),
    source,
    notes: [
      ...columns.flatMap((c) => c.parts.filter((p) => /^(check|unique|collate)$/.test(p.kind)).map((p) => `${c.name}: ${p.text}`)),
      ...items.filter((i) => i.kind === "check" || i.kind === "unique").map((i) => i.text),
    ],
  };
}

function keyColumns(text: string): string[] {
  const code = lex(text, "sqlite");
  const open = code.findIndex((t) => t.text === "(");
  return code.slice(open + 1).filter((t) => (t.kind === "word" || t.kind === "ident") && !/^(ASC|DESC|ON|CONFLICT|ROLLBACK|ABORT|FAIL|IGNORE|REPLACE|AUTOINCREMENT)$/i.test(t.kind === "word" ? t.text : "")).map(nameOf);
}

function designKeys(keys: TableForeignKey[]): DesignForeignKey[] {
  return keys.map((k) => ({ id: `f:${k.name}`, was: k.name, name: k.name, columns: k.columns.map((c) => `c:${c}`), refSchema: k.refSchema, refTable: k.refTable, refColumns: k.refColumns, onDelete: k.onDelete || "NO_ACTION", onUpdate: k.onUpdate || "NO_ACTION" }));
}

function describeIndex(i: TableIndex): string {
  const columns = i.keyColumns.map((c) => `${c.name}${c.descending ? " DESC" : ""}`).join(", ");
  return `${i.typeDesc} (${columns})${i.includedColumns.length > 0 ? ` INCLUDE (${i.includedColumns.join(", ")})` : ""}${i.filterDefinition ? ` WHERE ${i.filterDefinition}` : ""}`;
}

const isLocked = (i: TableIndex) => i.isUniqueConstraint || i.includedColumns.length > 0 || !!i.filterDefinition || !/^((NON)?CLUSTERED|BTREE)$/.test(i.typeDesc);

/** For the engines whose catalog gives every part. */
export function designFromDetails(d: TableDetails, typeOf: (c: ScriptTableColumn, i: number) => string): TableDesign {
  const pk = d.indexes.find((i) => i.isPrimaryKey);
  return {
    schema: d.schema,
    name: d.name,
    columns: d.columns.map((c, i) => ({
      id: `c:${c.name}`,
      was: c.name,
      name: c.name,
      type: typeOf(c, i),
      nullable: c.nullable,
      default: d.defaultConstraints.find((x) => x.column === c.name)?.definition ?? "",
      identity: c.isIdentity,
      computed: c.computedDefinition,
    })),
    primaryKey: pk?.keyColumns.map((c) => `c:${c.name}`) ?? [],
    primaryKeyName: pk?.name ?? null,
    indexes: d.indexes
      .filter((i) => !i.isPrimaryKey)
      .map((i) => ({
        id: `i:${i.name}`,
        was: i.name,
        name: i.name,
        columns: isLocked(i) ? [] : i.keyColumns.map((c) => ({ column: `c:${c.name}`, descending: c.descending })),
        unique: i.isUnique,
        locked: isLocked(i) ? describeIndex(i) : null,
        constraint: i.isUniqueConstraint,
        keep: i.typeDesc === "CLUSTERED" ? "CLUSTERED" : undefined,
      })),
    foreignKeys: designKeys(d.foreignKeys),
    notes: d.checkConstraints.map((c) => `${c.name}: CHECK ${c.definition}`),
  };
}

/** MySQL and MariaDB: from the server's own SHOW CREATE TABLE. */
export function mysqlDesign(name: string, text: string, keys: TableForeignKey[]): TableDesign {
  const { items } = readCreateTable(text, "mysql");
  const join = (c: ColumnText, kinds: RegExp) => joinText(c.parts.filter((p) => kinds.test(p.kind)).map((p) => p.text), " ") || undefined;
  const nameIn = (sql: string) => nameOf(lex(sql, "mysql").find((t) => t.kind === "ident")!);
  return {
    schema: "",
    name,
    columns: items.flatMap(({ column: c }): DesignColumn[] => {
      if (!c) return [];
      const written = (c.parts.find((p) => p.kind === "default")?.text ?? "").replace(/^default\s*/i, "");
      const fallback = /int|dec|num|float|double|real/i.test(c.type) ? written.replace(/^'([-\d.e+]+)'$/i, "$1") : written;
      return [
        {
          id: `c:${c.name}`,
          was: c.name,
          name: c.name,
          type: c.type,
          nullable: !c.parts.some((p) => p.kind === "notnull"),
          default: /^null$/i.test(fallback) ? "" : fallback,
          identity: c.parts.some((p) => p.kind === "autoinc"),
          computed: c.parts.find((p) => p.kind === "generated")?.text ?? null,
          keep: join(c, /^(other|check|comment)$/),
          textKeep: join(c, /^(charset|collate)$/),
        },
      ];
    }),
    primaryKey: items
      .filter((i) => i.kind === "primary")
      .flatMap((i) => {
        const plain = readPlainIndex(i.text.replace(/\s+USING \w+$/i, ""), "mysql");
        if (!plain) throw new Error("The primary key of this table uses a part of a column. The form cannot show that.");
        return plain.map((c) => `c:${c.name}`);
      }),
    primaryKeyName: null,
    indexes: items
      .filter((i) => i.kind === "key" || i.kind === "unique")
      .map((i) => {
        const plain = /^(unique )?key/i.test(i.text) ? readPlainIndex(i.text, "mysql") : null;
        const index = nameIn(i.text);
        return { id: `i:${index}`, was: index, name: index, columns: (plain ?? []).map((c) => ({ column: `c:${c.name}`, descending: c.descending })), unique: i.kind === "unique", locked: plain ? null : i.text };
      }),
    foreignKeys: designKeys(keys),
    notes: items.filter((i) => i.kind === "check").map((i) => i.text),
  };
}
