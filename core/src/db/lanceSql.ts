// Traces: BASED-LANCE-SQL
// SQL over local LanceDB directories, via DuckDB with the `lance` core extension. DuckDB scans the .lance
// files directly (`ATTACH ... (TYPE lance)`), with predicate pushdown. Created lazily on first SQL use: the
// extension downloads on first ever use, so merely connecting/browsing must never require network.
import { join } from "node:path";
import { DuckBridge, DuckSetupError, errMessage, sqlStringLiteral, type DuckDBConnection } from "./duckBridge";

export { DuckSetupError as LanceSqlSetupError, duckToWire } from "./duckBridge";

export interface LanceSqlSource {
  /** Root local directory of the connection (a LanceDB database, or a base folder of them). */
  dir: string;
  /** Base-folder subfolder names (the "schemas" the explorer shows), or null for a single-db dir. */
  folders: string[] | null;
}

function quoteIdent(name: string): string {
  if (name.includes('"')) throw new DuckSetupError(`Cannot attach LanceDB folder "${name}": names containing a double quote are not supported.`);
  return `"${name}"`;
}

export class LanceSqlBridge extends DuckBridge {
  // In a single database, a bare table name must resolve to it, as in the explorer.
  protected override readonly sessionSql: string | null;

  constructor(
    private readonly source: LanceSqlSource,
    rowCap: number,
  ) {
    super(rowCap);
    this.sessionSql = source.folders ? null : "USE db;";
  }

  protected async setup(internal: DuckDBConnection): Promise<void> {
    try {
      await internal.run("INSTALL lance; LOAD lance;");
    } catch (err) {
      throw new DuckSetupError(
        `Could not load the DuckDB Lance extension (it downloads from extensions.duckdb.org into %USERPROFILE%\\.duckdb on first use — check network access): ${errMessage(err)}`,
      );
    }
    if (!this.source.folders) {
      await internal.run(`ATTACH ${sqlStringLiteral(this.source.dir)} AS db (TYPE lance); USE db;`);
      return;
    }
    for (const folder of this.source.folders) {
      await internal.run(`ATTACH ${sqlStringLiteral(join(this.source.dir, folder))} AS ${quoteIdent(folder)} (TYPE lance)`);
    }
  }
}
