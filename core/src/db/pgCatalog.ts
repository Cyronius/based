// Traces: BASED-EXPLORER-CATALOG
import type { CatalogKind, CatalogObject } from "./types";

type Query = <T extends object>(text: string, values?: unknown[]) => Promise<T[]>;

const own = (classId: string, alias: string) =>
  `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
   AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.objid = ${alias}.oid AND x.classid = '${classId}'::regclass AND x.deptype = 'e')`;

/** The table column that a serial sequence belongs to. */
const OWNER = `LEFT JOIN pg_depend d ON d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass AND d.deptype = 'a' AND d.refobjsubid > 0
  LEFT JOIN pg_class t ON t.oid = d.refobjid LEFT JOIN pg_namespace tn ON tn.oid = t.relnamespace
  LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid`;

const FROM: Partial<Record<CatalogKind, { select: string; from: string; ddl: string }>> = {
  index: {
    select: `n.nspname AS schema, c.relname AS name, t.relname AS table, CASE WHEN i.indisunique THEN 'unique ' ELSE '' END || am.amname AS detail`,
    from: `pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_am am ON am.oid = c.relam JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE NOT c.relispartition AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = c.oid AND k.contype IN ('p', 'u', 'x')) AND ${own("pg_class", "t")}`,
    ddl: `pg_get_indexdef(c.oid) || ';' AS create, format('DROP INDEX IF EXISTS %I.%I;', n.nspname, c.relname) AS drop`,
  },
  trigger: {
    select: `n.nspname AS schema, g.tgname AS name, t.relname AS table, CASE WHEN g.tgenabled = 'D' THEN 'disabled' END AS detail`,
    from: `pg_trigger g JOIN pg_class t ON t.oid = g.tgrelid JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE NOT g.tgisinternal AND NOT t.relispartition AND ${own("pg_class", "t")}`,
    ddl: `pg_get_triggerdef(g.oid, true) || ';' AS create, format('DROP TRIGGER IF EXISTS %I ON %I.%I;', g.tgname, n.nspname, t.relname) AS drop`,
  },
  sequence: {
    select: `n.nspname AS schema, c.relname AS name, NULL AS table, coalesce('for ' || t.relname || '.' || a.attname, format_type(s.seqtypid, NULL)) AS detail`,
    from: `pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid JOIN pg_namespace n ON n.oid = c.relnamespace ${OWNER}
      WHERE NOT EXISTS (SELECT 1 FROM pg_depend i WHERE i.objid = c.oid AND i.classid = 'pg_class'::regclass AND i.deptype = 'i') AND ${own("pg_class", "c")}`,
    ddl: `format(E'CREATE SEQUENCE %I.%I\\n  AS %s\\n  INCREMENT BY %s\\n  MINVALUE %s\\n  MAXVALUE %s\\n  START WITH %s\\n  CACHE %s\\n  %s;', n.nspname, c.relname,
            format_type(s.seqtypid, NULL), s.seqincrement, s.seqmin, s.seqmax, s.seqstart, s.seqcache, CASE WHEN s.seqcycle THEN 'CYCLE' ELSE 'NO CYCLE' END)
          || CASE WHEN t.oid IS NULL THEN '' ELSE format(E'\\nALTER SEQUENCE %I.%I OWNED BY %I.%I.%I;', n.nspname, c.relname, tn.nspname, t.relname, a.attname) END AS create,
          format('DROP SEQUENCE IF EXISTS %I.%I;', n.nspname, c.relname) AS drop`,
  },
  type: {
    select: `n.nspname AS schema, y.typname AS name, NULL AS table, CASE y.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range' ELSE 'composite' END AS detail`,
    from: `pg_type y JOIN pg_namespace n ON n.oid = y.typnamespace LEFT JOIN pg_class c ON c.oid = y.typrelid
      WHERE (y.typtype IN ('e', 'd', 'r') OR (y.typtype = 'c' AND c.relkind = 'c')) AND ${own("pg_type", "y")}`,
    ddl: `CASE y.typtype
        WHEN 'e' THEN format('CREATE TYPE %I.%I AS ENUM (%s);', n.nspname, y.typname, (SELECT string_agg(quote_literal(enumlabel), ', ' ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = y.oid))
        WHEN 'd' THEN format('CREATE DOMAIN %I.%I AS %s', n.nspname, y.typname, format_type(y.typbasetype, y.typtypmod))
          || coalesce((SELECT format(' COLLATE %I.%I', ln.nspname, l.collname) FROM pg_collation l JOIN pg_namespace ln ON ln.oid = l.collnamespace JOIN pg_type b ON b.oid = y.typbasetype WHERE l.oid = y.typcollation AND y.typcollation <> b.typcollation), '')
          || coalesce(' DEFAULT ' || y.typdefault, '') || CASE WHEN y.typnotnull THEN ' NOT NULL' ELSE '' END
          || coalesce((SELECT string_agg(format(E'\\n  CONSTRAINT %I %s', k.conname, pg_get_constraintdef(k.oid)), '' ORDER BY k.conname) FROM pg_constraint k WHERE k.contypid = y.oid AND k.contype = 'c'), '') || ';'
        WHEN 'r' THEN (SELECT format('CREATE TYPE %I.%I AS RANGE (SUBTYPE = %s%s);', n.nspname, y.typname, format_type(r.rngsubtype, NULL),
            CASE WHEN r.rngsubdiff <> 0 THEN ', SUBTYPE_DIFF = ' || r.rngsubdiff::regproc ELSE '' END) FROM pg_range r WHERE r.rngtypid = y.oid)
        ELSE format(E'CREATE TYPE %I.%I AS (\\n  %s\\n);', n.nspname, y.typname, (SELECT string_agg(format('%I %s', attname, format_type(atttypid, atttypmod)), E',\\n  ' ORDER BY attnum) FROM pg_attribute WHERE attrelid = y.typrelid AND attnum > 0 AND NOT attisdropped))
      END AS create, format(CASE y.typtype WHEN 'd' THEN 'DROP DOMAIN IF EXISTS %I.%I;' ELSE 'DROP TYPE IF EXISTS %I.%I;' END, n.nspname, y.typname) AS drop`,
  },
};

export const PG_CATALOG: CatalogKind[] = ["index", "trigger", "sequence", "type"];

export function listPgCatalog(query: Query, kind: CatalogKind): Promise<CatalogObject[]> {
  const part = FROM[kind];
  return part ? query<CatalogObject>(`SELECT '${kind}' AS type, ${part.select} FROM ${part.from} ORDER BY 2, 3, 4`) : Promise.resolve([]);
}

export async function pgCatalogDdl(query: Query, o: CatalogObject): Promise<{ create: string; drop: string }> {
  const part = FROM[o.type];
  const name = { index: "c.relname", trigger: "g.tgname", sequence: "c.relname", type: "y.typname", synonym: "" }[o.type];
  const table = o.type === "trigger" ? " AND t.relname = $3" : "";
  const [row] = part
    ? await query<{ create: string; drop: string }>(`SELECT ${part.ddl} FROM ${part.from} AND n.nspname = $1 AND ${name} = $2${table}`, [o.schema, o.name, ...(table ? [o.table] : [])])
    : [];
  if (!row) throw new Error(`No ${o.type} ${o.schema}.${o.name} in this database.`);
  return row;
}
