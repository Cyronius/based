// Traces: BASED-QUERY-ERROR-LINE — map engine error lines to lines of the submitted text.

/** DuckDB appends "LINE n:" to many errors; n counts lines of the whole script, not of the statement. */
export function duckErrorLine(message: string): number | null {
  return duckErrorPosition(message)?.line ?? null;
}

/** Line plus the 1-based column of DuckDB's ^ caret; no column when DuckDB cut the line short ("..."). */
export function duckErrorPosition(message: string): { line: number; column: number | null } | null {
  const m = /^(LINE (\d+): )(.*)\n( *)\^/m.exec(message);
  if (!m) {
    const bare = /^LINE (\d+):/m.exec(message);
    return bare ? { line: Number(bare[1]), column: null } : null;
  }
  const column = m[3]!.startsWith("...") ? null : m[4]!.length - m[1]!.length + 1;
  return { line: Number(m[2]), column: column != null && column >= 1 ? column : null };
}
