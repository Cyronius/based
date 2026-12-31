// Traces: BASED-SESSION-MONITOR
// What each server says about its sessions. The monitor's own connection stays out of the list.
import type { ServerActivity, ServerLock, ServerSessionInfo, StopSession } from "./types";

type Row = Record<string, unknown>;
const text = (v: unknown) => (v == null || v === "" ? null : String(v).trim());
const num = (v: unknown) => (v == null ? null : Math.max(0, Math.floor(Number(v))));
const GONE = "This session has ended already.";

type NamedQuery = (sql: string, inputs?: Record<string, string>) => Promise<Row[]>;

const MSSQL_LOGIN = "CONVERT(varchar(33), s.login_time, 126)";

export async function mssqlActivity(query: NamedQuery): Promise<ServerActivity> {
  const rows = await query(`
    SELECT s.session_id AS id, ${MSSQL_LOGIN} AS token, s.login_name, s.host_name, s.program_name, DB_NAME(COALESCE(r.database_id, s.database_id)) AS db,
           r.session_id AS request, r.wait_type, r.wait_resource, r.blocking_session_id AS blocker, s.open_transaction_count AS open_transactions,
           IIF(r.session_id IS NULL, DATEDIFF(second, s.last_request_end_time, GETDATE()), r.total_elapsed_time / 1000) AS seconds,
           IIF(r.session_id IS NULL, t.text, SUBSTRING(t.text, r.statement_start_offset / 2 + 1, IIF(r.statement_end_offset <= 0, 100000, (r.statement_end_offset - r.statement_start_offset) / 2 + 1))) AS sql
    FROM sys.dm_exec_sessions s
    OUTER APPLY (SELECT TOP 1 * FROM sys.dm_exec_requests q WHERE q.session_id = s.session_id ORDER BY q.blocking_session_id DESC) r
    OUTER APPLY (SELECT TOP 1 c.most_recent_sql_handle AS handle FROM sys.dm_exec_connections c WHERE c.session_id = s.session_id) c
    OUTER APPLY sys.dm_exec_sql_text(COALESCE(r.sql_handle, c.handle)) t
    WHERE s.is_user_process = 1 AND s.session_id <> @@SPID`).catch((err: Error) => {
    if (!/permission/i.test(err.message)) throw err;
    throw new Error(`${err.message} This login needs VIEW SERVER STATE, or VIEW DATABASE STATE on Azure SQL Database.`);
  });
  return {
    note: null,
    sessions: rows.map((r): ServerSessionInfo => {
      const blocker = Number(r.blocker ?? 0);
      const blockedBy = blocker > 0 && blocker !== Number(r.id) ? [String(blocker)] : [];
      const inTransaction = Number(r.open_transactions) > 0;
      return {
        id: String(r.id),
        token: String(r.token),
        user: String(r.login_name),
        host: text(r.host_name),
        program: text(r.program_name),
        database: text(r.db),
        state: r.request == null ? (inTransaction ? "idle in transaction" : "idle") : blockedBy.length > 0 ? "waiting" : "running",
        waitingFor: text([r.wait_type, r.wait_resource].filter(Boolean).join(" ")),
        blockedBy,
        inTransaction,
        seconds: num(r.seconds),
        sql: text(r.sql),
      };
    }),
  };
}

export async function mssqlLocks(query: NamedQuery, id: string): Promise<ServerLock[]> {
  // NOLOCK: a lock on the schema would also block a plain read of these names.
  const rows = await query(
    `SELECT TOP 200 COALESCE(s.name + '.' + o.name, IIF(l.resource_database_id = DB_ID(), l.resource_description, 'in ' + DB_NAME(l.resource_database_id))) AS object,
            l.resource_type AS kind, l.request_mode AS mode, IIF(l.request_status = 'GRANT', 1, 0) AS granted, COUNT(*) AS n
     FROM sys.dm_tran_locks l
     LEFT JOIN sys.partitions p WITH (NOLOCK) ON l.resource_type IN ('KEY', 'PAGE', 'RID', 'HOBT') AND l.resource_database_id = DB_ID() AND p.hobt_id = l.resource_associated_entity_id
     LEFT JOIN sys.objects o WITH (NOLOCK) ON o.object_id = IIF(l.resource_type = 'OBJECT' AND l.resource_database_id = DB_ID(), l.resource_associated_entity_id, p.object_id)
     LEFT JOIN sys.schemas s WITH (NOLOCK) ON s.schema_id = o.schema_id
     WHERE l.request_session_id = @id AND l.resource_type <> 'DATABASE'
     GROUP BY COALESCE(s.name + '.' + o.name, IIF(l.resource_database_id = DB_ID(), l.resource_description, 'in ' + DB_NAME(l.resource_database_id))), l.resource_type, l.request_mode, l.request_status
     ORDER BY granted, object, kind`,
    { id },
  );
  return rows.map(toLock);
}

export async function mssqlStop(query: NamedQuery, { id, token }: StopSession): Promise<void> {
  const spid = wholeNumber(id);
  const [row] = await query(
    `DECLARE @found bit = 0;
     IF EXISTS (SELECT 1 FROM sys.dm_exec_sessions s WHERE s.session_id = ${spid} AND ${MSSQL_LOGIN} = @token) BEGIN SET @found = 1; KILL ${spid}; END
     SELECT @found AS found`,
    { token },
  );
  if (!row?.found) throw new Error(GONE);
}

type PgQuery = <T extends object>(sql: string, values?: unknown[]) => Promise<T[]>;

export async function pgActivity(query: PgQuery): Promise<ServerActivity> {
  const rows = await query<Row>(
    `SELECT pid AS id, backend_start::text AS token, usename, coalesce(client_hostname, host(client_addr)) AS host, coalesce(nullif(application_name, ''), nullif(backend_type, 'client backend')) AS program,
            datname, state, wait_event_type, wait_event, to_json(pg_blocking_pids(pid)) AS blockers, xact_start IS NOT NULL AS in_tx,
            extract(epoch FROM clock_timestamp() - CASE WHEN state = 'active' THEN query_start ELSE coalesce(state_change, backend_start) END)::int AS seconds,
            query AS sql
       FROM pg_stat_activity WHERE (backend_type IN ('client backend', 'autovacuum worker') OR (backend_type IS NULL AND datname IS NOT NULL)) AND pid <> pg_backend_pid()`,
  );
  // Without this role the server hides the state and the statement of other users.
  const [role] = await query<{ all: boolean }>(`SELECT pg_has_role('pg_read_all_stats', 'MEMBER') AS all`);
  return {
    note: !role?.all ? "This account sees the statements of its own sessions only. The role pg_read_all_stats shows all of them." : null,
    sessions: rows.map((r): ServerSessionInfo => {
      const blockers = typeof r.blockers === "string" ? (JSON.parse(r.blockers) as number[]) : ((r.blockers ?? []) as number[]);
      const blockedBy = [...new Set(blockers.filter((p) => p > 0).map(String))];
      const active = r.state === "active";
      return {
        id: String(r.id),
        token: String(r.token ?? ""),
        user: String(r.usename ?? ""),
        host: text(r.host),
        program: text(r.program),
        database: text(r.datname),
        state: active ? (blockedBy.length > 0 ? "waiting" : "running") : String(r.state).startsWith("idle in transaction") ? "idle in transaction" : r.state === "idle" ? "idle" : "unknown",
        waitingFor: active && r.wait_event ? `${r.wait_event_type}: ${r.wait_event}` : null,
        blockedBy,
        inTransaction: !!r.in_tx,
        seconds: num(r.seconds),
        sql: text(r.sql),
      };
    }),
  };
}

export async function pgLocks(query: PgQuery, id: string): Promise<ServerLock[]> {
  const rows = await query<Row>(
    `SELECT coalesce(n.nspname || '.' || c.relname, 'transaction ' || l.transactionid::text, 'object ' || l.relation::text, l.locktype) AS object,
            l.locktype AS kind, l.mode, l.granted, count(*)::int AS n
       FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation AND l.database IN (0, (SELECT oid FROM pg_database WHERE datname = current_database()))
       LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE l.pid = $1 AND l.locktype <> 'virtualxid' GROUP BY 1, 2, 3, 4 ORDER BY l.granted, 1, 3 LIMIT 200`,
    [wholeNumber(id)],
  );
  return rows.map(toLock);
}

export async function pgStop(query: PgQuery, { id, token, how }: StopSession): Promise<void> {
  if (!token) throw new Error("The server hides the login time of this session from this account, so based does not stop it.");
  const [row] = await query<{ done: boolean }>(
    `SELECT ${how === "cancel" ? "pg_cancel_backend" : "pg_terminate_backend"}(pid) AS done FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2::timestamptz`,
    [wholeNumber(id), token],
  );
  if (!row?.done) throw new Error(GONE);
}

type MysqlQuery = <T>(sql: string, values?: unknown[]) => Promise<T[]>;

const MYSQL_WAITS = `SELECT r.PROCESSLIST_ID AS waiter, b.PROCESSLIST_ID AS blocker FROM performance_schema.data_lock_waits w
    JOIN performance_schema.threads r ON r.THREAD_ID = w.REQUESTING_THREAD_ID JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID
  UNION SELECT r.PROCESSLIST_ID, b.PROCESSLIST_ID FROM performance_schema.metadata_locks p
    JOIN performance_schema.metadata_locks g ON g.OBJECT_TYPE = p.OBJECT_TYPE AND g.OBJECT_SCHEMA = p.OBJECT_SCHEMA AND g.OBJECT_NAME = p.OBJECT_NAME AND g.LOCK_STATUS = 'GRANTED' AND g.OWNER_THREAD_ID <> p.OWNER_THREAD_ID
    JOIN performance_schema.threads r ON r.THREAD_ID = p.OWNER_THREAD_ID JOIN performance_schema.threads b ON b.THREAD_ID = g.OWNER_THREAD_ID
    WHERE p.LOCK_STATUS = 'PENDING' AND p.OBJECT_TYPE = 'TABLE'`;
const MARIADB_WAITS = `SELECT DISTINCT r.trx_mysql_thread_id AS waiter, b.trx_mysql_thread_id AS blocker FROM information_schema.INNODB_LOCK_WAITS w
    JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id`;

export async function mysqlActivity(query: MysqlQuery, maria: boolean): Promise<ServerActivity> {
  let note: string | null = null;
  const optional = <T>(sql: string): Promise<T[]> =>
    query<T>(sql).catch((err: Error) => {
      note ??= `Some details are missing: ${err.message}`;
      return [];
    });
  // One after the other: parallel queries would show each other in the list.
  const rows = await query<Row>(
    `SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS seconds, STATE AS state, INFO AS info
       FROM information_schema.PROCESSLIST WHERE ID <> CONNECTION_ID() AND COMMAND <> 'Daemon' AND USER NOT IN ('system user', 'event_scheduler')`,
  );
  const open = await optional<{ id: number }>("SELECT trx_mysql_thread_id AS id FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id > 0");
  const waits = await optional<{ waiter: number; blocker: number }>(maria ? MARIADB_WAITS : MYSQL_WAITS);
  const inTx = new Set(open.map((o) => String(o.id)));
  return {
    note,
    sessions: rows.map((r): ServerSessionInfo => {
      const id = String(r.id);
      const blockedBy = [...new Set(waits.filter((w) => String(w.waiter) === id).map((w) => String(w.blocker)))];
      const idle = r.command === "Sleep";
      return {
        id,
        token: "",
        user: String(r.user),
        host: text(r.host),
        program: null,
        database: text(r.db),
        state: idle ? (inTx.has(id) ? "idle in transaction" : "idle") : blockedBy.length > 0 ? "waiting" : "running",
        waitingFor: idle ? null : text(r.state),
        blockedBy,
        inTransaction: inTx.has(id),
        seconds: num(r.seconds),
        sql: text(r.info),
      };
    }),
  };
}

export async function mysqlLocks(query: MysqlQuery, maria: boolean, id: string): Promise<ServerLock[]> {
  const rows = maria
    ? // MariaDB lists only the locks that take part in a wait.
      await query<Row>(
        `SELECT l.lock_table AS object, l.lock_type AS kind, l.lock_mode AS mode, IF(t.trx_requested_lock_id = l.lock_id, 0, 1) AS granted, COUNT(*) AS n
           FROM information_schema.INNODB_LOCKS l JOIN information_schema.INNODB_TRX t ON t.trx_id = l.lock_trx_id WHERE t.trx_mysql_thread_id = ? GROUP BY 1, 2, 3, 4`,
        [wholeNumber(id)],
      )
    : await query<Row>(
        `SELECT CONCAT(l.OBJECT_SCHEMA, '.', l.OBJECT_NAME) AS object, l.LOCK_TYPE AS kind, l.LOCK_MODE AS mode, l.LOCK_STATUS = 'GRANTED' AS granted, COUNT(*) AS n
           FROM performance_schema.data_locks l JOIN performance_schema.threads t ON t.THREAD_ID = l.THREAD_ID WHERE t.PROCESSLIST_ID = ? GROUP BY 1, 2, 3, 4
         UNION ALL
         SELECT CONCAT(l.OBJECT_SCHEMA, '.', l.OBJECT_NAME), 'METADATA', l.LOCK_TYPE, l.LOCK_STATUS = 'GRANTED', COUNT(*)
           FROM performance_schema.metadata_locks l JOIN performance_schema.threads t ON t.THREAD_ID = l.OWNER_THREAD_ID WHERE t.PROCESSLIST_ID = ? AND l.OBJECT_TYPE = 'TABLE' GROUP BY 1, 2, 3, 4
         ORDER BY 4, 1 LIMIT 200`,
        [wholeNumber(id), wholeNumber(id)],
      );
  return rows.map(toLock);
}

/** MySQL never gives the id of an old connection to a new one, so it needs no token. */
export async function mysqlStop(query: MysqlQuery, { id, how }: StopSession): Promise<void> {
  await query(`KILL ${how === "cancel" ? "QUERY " : ""}${wholeNumber(id)}`);
}

const toLock = (r: Row): ServerLock => ({ object: String(r.object ?? ""), kind: String(r.kind).toLowerCase(), mode: String(r.mode), granted: !!Number(r.granted), count: Number(r.n) });

function wholeNumber(id: string): number {
  if (!/^\d{1,18}$/.test(id)) throw new Error("This is not a session id.");
  return Number(id);
}
