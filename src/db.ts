import pg from "pg";
import { describeConnection, requireConnectionString, scrub, type Config, type TableName } from "./config.ts";
import { LOCK_PREFIX } from "./constants.ts";
import { MonarchError, describeError } from "./errors.ts";

/** A connection failure. `pgCode` is the SQLSTATE or system error code, when there is one. */
export class ConnectionError extends MonarchError {
  readonly pgCode: string | undefined;

  constructor(message: string, cause: unknown) {
    super("CONNECTION_FAILED", message, { cause });
    this.pgCode = cause instanceof Error && "code" in cause ? String(cause.code) : undefined;
  }
}

export interface Connection {
  client: pg.Client;
  /** Redacted `user@host:port/database`. */
  target: string;
}

/** The migrations table as used in SQL. */
export interface ResolvedTable {
  schema: string | null;
  name: string;
  /** Fully quoted name. */
  sql: string;
  /** `schema.name`, unquoted. */
  display: string;
}

/** A row of the migrations table. */
export interface AppliedRow {
  id: string;
  name: string;
  checksum: string;
  applied_at: Date;
}

/** Quotes an SQL identifier. */
export function quoteIdent(name: string): string {
  if (name.includes("\0")) throw new MonarchError("CONFIG_INVALID", "Identifiers cannot contain NUL.");
  return `"${name.replaceAll('"', '""')}"`;
}

/** The only row of a query that always returns one. */
function onlyRow<R extends pg.QueryResultRow>(result: pg.QueryResult<R>): R {
  const [row] = result.rows;
  if (row === undefined) throw new Error("Expected the query to return a row.");
  return row;
}

/**
 * Opens one `pg.Client` (never a Pool: session advisory locks belong to a
 * single connection). Failures are reported with the redacted target only.
 */
export async function connectTo(connectionString: string): Promise<Connection> {
  const { target } = describeConnection(connectionString);
  const client = new pg.Client({ connectionString });
  // An idle connection that drops would otherwise crash the process.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (err) {
    client.end().catch(() => {});
    throw new ConnectionError(`Could not connect to ${target}: ${scrub(describeError(err), connectionString)}`, err);
  }
  return { client, target };
}

/** Connects using the configured connection string. */
export function connect(config: Config): Promise<Connection> {
  return connectTo(requireConnectionString(config));
}

/** Ends a client, ignoring errors from an already-broken connection. */
export async function closeQuietly(client: pg.Client): Promise<void> {
  try {
    await client.end();
  } catch {
    // nothing useful to do
  }
}

/**
 * Resolves the migrations table for use in SQL. An unqualified table is pinned
 * to the schema it resolves to now, so a migration that changes `search_path`
 * cannot redirect the tool's own queries.
 */
export async function resolveTable(client: pg.Client, table: TableName): Promise<ResolvedTable> {
  let schema = table.schema;
  if (!schema) {
    // null when search_path matches no schema
    schema = onlyRow(await client.query<{ schema: string | null }>("select current_schema() as schema")).schema;
  }
  return {
    schema: table.schema,
    name: table.name,
    sql: schema ? `${quoteIdent(schema)}.${quoteIdent(table.name)}` : quoteIdent(table.name),
    display: schema ? `${schema}.${table.name}` : table.name,
  };
}

export async function tableExists(client: pg.Client, table: ResolvedTable): Promise<boolean> {
  const result = await client.query<{ present: boolean }>("select to_regclass($1) is not null as present", [table.sql]);
  return onlyRow(result).present;
}

/**
 * Creates the schema (when qualified) and the migrations table. Existence is
 * checked first, so a role that can use but not create in the schema still works.
 */
export async function ensureTable(client: pg.Client, table: ResolvedTable): Promise<void> {
  if (table.schema) {
    const { rows } = await client.query("select 1 from pg_namespace where nspname = $1", [table.schema]);
    if (rows.length === 0) await client.query(`create schema if not exists ${quoteIdent(table.schema)}`);
  }
  if (await tableExists(client, table)) return;
  await client.query(
    `create table if not exists ${table.sql} (
       id          text primary key,
       name        text not null,
       checksum    text not null,
       applied_at  timestamptz not null default now()
     )`,
  );
}

/** Reads every applied migration. A missing table means nothing is applied. */
export async function readApplied(client: pg.Client, table: ResolvedTable): Promise<AppliedRow[]> {
  if (!(await tableExists(client, table))) return [];
  const { rows } = await client.query<AppliedRow>(
    `select id, name, checksum, applied_at from ${table.sql} order by id`,
  );
  return rows;
}

/** Records a migration. */
export async function insertApplied(
  client: pg.Client,
  table: ResolvedTable,
  migration: Pick<AppliedRow, "id" | "name" | "checksum">,
): Promise<void> {
  await client.query(`insert into ${table.sql} (id, name, checksum) values ($1, $2, $3)`, [
    migration.id,
    migration.name,
    migration.checksum,
  ]);
}

function lockKey(table: ResolvedTable): string {
  return `${LOCK_PREFIX}${table.display}`;
}

/**
 * Takes the session-level advisory lock for this table, waiting if another
 * process holds it.
 * @param onWait called once if the lock is not immediately free
 */
export async function acquireLock(client: pg.Client, table: ResolvedTable, onWait?: () => void): Promise<void> {
  const key = lockKey(table);
  const result = await client.query<{ locked: boolean }>("select pg_try_advisory_lock(hashtext($1)) as locked", [key]);
  if (onlyRow(result).locked) return;
  onWait?.();
  await client.query("select pg_advisory_lock(hashtext($1))", [key]);
}

export async function releaseLock(client: pg.Client, table: ResolvedTable): Promise<void> {
  try {
    await client.query("select pg_advisory_unlock(hashtext($1))", [lockKey(table)]);
  } catch {
    // The connection is gone, which releases the lock anyway.
  }
}

export interface PingResult {
  /** Redacted `user@host:port/database`. */
  target: string;
  database: string;
  user: string;
  version: string;
}

/** Connects and asks the server who it is. */
export async function ping(config: Config): Promise<PingResult> {
  const { client, target } = await connect(config);
  try {
    const result = await client.query<{ database: string; user: string; version: string }>(
      "select current_database() as database, current_user as user, current_setting('server_version') as version",
    );
    const { database, user, version } = onlyRow(result);
    return { target, database, user, version: version.split(" ")[0] ?? version };
  } finally {
    await closeQuietly(client);
  }
}
