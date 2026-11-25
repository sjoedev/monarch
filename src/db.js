import pg from "pg";
import { describeConnection, requireConnectionString, scrub } from "./config.js";
import { LOCK_PREFIX } from "./constants.js";
import { AcmeError, describeError } from "./errors.js";

/**
 * Quotes an SQL identifier.
 * @param {string} name
 */
export function quoteIdent(name) {
  if (name.includes("\0")) throw new AcmeError("CONFIG_INVALID", "Identifiers cannot contain NUL.");
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * @typedef {object} Connection
 * @property {pg.Client} client
 * @property {string} target        redacted `user@host:port/database`
 */

/**
 * Opens one `pg.Client` (never a Pool: session advisory locks belong to a
 * single connection). Failures are reported with the redacted target only.
 * @param {string} connectionString
 * @returns {Promise<Connection>}
 */
export async function connectTo(connectionString) {
  const { target } = describeConnection(connectionString);
  const client = new pg.Client({ connectionString });
  // An idle connection that drops would otherwise crash the process.
  client.on("error", () => {});
  try {
    await client.connect();
  } catch (err) {
    client.end().catch(() => {});
    throw new AcmeError(
      "CONNECTION_FAILED",
      `Could not connect to ${target}: ${scrub(describeError(err), connectionString)}`,
      { cause: err, pgCode: err.code },
    );
  }
  return { client, target };
}

/**
 * Connects using the configured connection string.
 * @param {import("./config.js").Config} config
 */
export function connect(config) {
  return connectTo(requireConnectionString(config));
}

/** Ends a client, ignoring errors from an already-broken connection. */
export async function closeQuietly(client) {
  try {
    await client.end();
  } catch {
    // nothing useful to do
  }
}

/**
 * The migrations table as used in SQL. An unqualified table is pinned to the
 * schema it resolves to now, so a migration that changes `search_path` cannot
 * redirect the tool's own queries.
 * @typedef {object} ResolvedTable
 * @property {string|null} schema
 * @property {string} name
 * @property {string} sql           fully quoted name
 * @property {string} display       `schema.name`, unquoted
 */

/**
 * @param {pg.Client} client
 * @param {import("./config.js").TableName} table
 * @returns {Promise<ResolvedTable>}
 */
export async function resolveTable(client, table) {
  let schema = table.schema;
  if (!schema) {
    const { rows } = await client.query("select current_schema() as schema");
    schema = rows[0].schema; // null when search_path matches no schema
  }
  return {
    schema: table.schema,
    name: table.name,
    sql: schema ? `${quoteIdent(schema)}.${quoteIdent(table.name)}` : quoteIdent(table.name),
    display: schema ? `${schema}.${table.name}` : table.name,
  };
}

/**
 * @param {pg.Client} client
 * @param {ResolvedTable} table
 */
export async function tableExists(client, table) {
  const { rows } = await client.query("select to_regclass($1) is not null as present", [table.sql]);
  return rows[0].present;
}

/**
 * Creates the schema (when qualified) and the migrations table. Existence is
 * checked first, so a role that can use but not create in the schema still works.
 * @param {pg.Client} client
 * @param {ResolvedTable} table
 */
export async function ensureTable(client, table) {
  if (table.schema) {
    const { rows } = await client.query("select 1 from pg_namespace where nspname = $1", [
      table.schema,
    ]);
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

/**
 * @typedef {object} AppliedRow
 * @property {string} id
 * @property {string} name
 * @property {string} checksum
 * @property {Date} applied_at
 */

/**
 * Reads every applied migration. A missing table means nothing is applied.
 * @param {pg.Client} client
 * @param {ResolvedTable} table
 * @returns {Promise<AppliedRow[]>}
 */
export async function readApplied(client, table) {
  if (!(await tableExists(client, table))) return [];
  const { rows } = await client.query(
    `select id, name, checksum, applied_at from ${table.sql} order by id`,
  );
  return rows;
}

/**
 * Records a migration.
 * @param {pg.Client} client
 * @param {ResolvedTable} table
 * @param {{ id: string, name: string, checksum: string }} migration
 */
export function insertApplied(client, table, migration) {
  return client.query(`insert into ${table.sql} (id, name, checksum) values ($1, $2, $3)`, [
    migration.id,
    migration.name,
    migration.checksum,
  ]);
}

/** @param {ResolvedTable} table */
function lockKey(table) {
  return `${LOCK_PREFIX}${table.display}`;
}

/**
 * Takes the session-level advisory lock for this table, waiting if another
 * process holds it.
 * @param {pg.Client} client
 * @param {ResolvedTable} table
 * @param {() => void} [onWait] called once if the lock is not immediately free
 */
export async function acquireLock(client, table, onWait) {
  const key = lockKey(table);
  const { rows } = await client.query("select pg_try_advisory_lock(hashtext($1)) as locked", [key]);
  if (rows[0].locked) return;
  onWait?.();
  await client.query("select pg_advisory_lock(hashtext($1))", [key]);
}

/**
 * @param {pg.Client} client
 * @param {ResolvedTable} table
 */
export async function releaseLock(client, table) {
  try {
    await client.query("select pg_advisory_unlock(hashtext($1))", [lockKey(table)]);
  } catch {
    // The connection is gone, which releases the lock anyway.
  }
}

/**
 * Connects and asks the server who it is.
 * @param {import("./config.js").Config} config
 * @returns {Promise<{ target: string, database: string, user: string, version: string }>}
 */
export async function ping(config) {
  const { client, target } = await connect(config);
  try {
    const { rows } = await client.query(
      "select current_database() as database, current_user as user, current_setting('server_version') as version",
    );
    const { database, user, version } = rows[0];
    return { target, database, user, version: version.split(" ")[0] };
  } finally {
    await closeQuietly(client);
  }
}
