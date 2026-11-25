import { access } from "node:fs/promises";
import {
  describeConnection,
  displayPath,
  hostFromUrl,
  requireConnectionString,
  withDatabase,
} from "./config.js";
import { PROTECTED_DATABASES } from "./constants.js";
import { closeQuietly, connect, connectTo, quoteIdent } from "./db.js";
import { AcmeError, describeError, formatSqlError, isDatabaseError } from "./errors.js";
import { discoverMigrations, readNormalized } from "./files.js";
import { upWithFiles } from "./migrate.js";

/**
 * Whether a host is local enough for the dev commands. An empty host or one
 * starting with `/` is a Unix socket and always allowed.
 * @param {string} host
 * @param {readonly string[]} allowedHosts
 */
export function isHostAllowed(host, allowedHosts) {
  if (host === "" || host.startsWith("/")) return true;
  return allowedHosts.includes(host);
}

/**
 * Checks that a dev command may touch the configured database, and returns
 * what it will touch. Throws `HOST_NOT_ALLOWED` for a host off the allowlist
 * (unless `force`) and `PROTECTED_DATABASE` for a system database when
 * `destructive`, even with `force`.
 * @param {import("./config.js").Config} config
 * @param {{ command: string, force?: boolean, destructive?: boolean }} opts
 *   `command` is shown in messages, such as `db drop`.
 */
export function checkTarget(config, { command, force = false, destructive = false }) {
  const connectionString = requireConnectionString(config);
  const connection = describeConnection(connectionString);
  if (destructive && PROTECTED_DATABASES.includes(connection.database)) {
    throw new AcmeError(
      "PROTECTED_DATABASE",
      `Refusing to run \`${command}\` against ${connection.database}: it is a system database.`,
    );
  }
  const host = hostFromUrl(connectionString);
  if (!force && !isHostAllowed(host, config.allowedHosts)) {
    throw new AcmeError(
      "HOST_NOT_ALLOWED",
      `Refusing to run \`${command}\` against ${host}: host is not in\n` +
        `allowedHosts (${config.allowedHosts.join(", ")}). db commands are for local\n` +
        "databases. Add the host to allowedHosts in acme.json, or pass --force.",
    );
  }
  return connection;
}

/**
 * Connects to the maintenance database (`postgres`, falling back to
 * `template1` when that does not exist).
 * @param {string} connectionString
 */
async function connectMaintenance(connectionString) {
  try {
    return await connectTo(withDatabase(connectionString, "postgres"));
  } catch (err) {
    if (err.pgCode !== "3D000") throw err;
    return connectTo(withDatabase(connectionString, "template1"));
  }
}

/** @param {import("pg").Client} client @param {string} database */
async function databaseExists(client, database) {
  const { rows } = await client.query("select 1 from pg_database where datname = $1", [database]);
  return rows.length > 0;
}

/**
 * Creates the database named in the connection string.
 * @param {import("./config.js").Config} config
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{ database: string }>}
 */
export async function createDatabase(config, { force = false } = {}) {
  const { database } = checkTarget(config, { command: "db create", force });
  return createDatabaseUnchecked(config, database);
}

async function createDatabaseUnchecked(config, database) {
  const { client } = await connectMaintenance(requireConnectionString(config));
  try {
    const exists = () => new AcmeError("DB_EXISTS", `Database ${database} already exists.`);
    if (await databaseExists(client, database)) throw exists();
    try {
      await client.query(`create database ${quoteIdent(database)}`);
    } catch (err) {
      if (err.code === "42P04") throw exists(); // created by someone else meanwhile
      throw err;
    }
    return { database };
  } finally {
    await closeQuietly(client);
  }
}

/**
 * Drops the database named in the connection string, ending other sessions on
 * it. Does nothing when it does not exist. Postgres 13 or newer.
 * @param {import("./config.js").Config} config
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{ database: string, dropped: boolean }>}
 */
export async function dropDatabase(config, { force = false } = {}) {
  const { database } = checkTarget(config, { command: "db drop", force, destructive: true });
  return dropDatabaseUnchecked(config, database);
}

async function dropDatabaseUnchecked(config, database) {
  const { client } = await connectMaintenance(requireConnectionString(config));
  try {
    if (!(await databaseExists(client, database))) return { database, dropped: false };
    await client.query(`drop database if exists ${quoteIdent(database)} with (force)`);
    return { database, dropped: true };
  } finally {
    await closeQuietly(client);
  }
}

/**
 * Runs the seed file against the target database as one transaction.
 * @param {import("./config.js").Config} config
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{ file: string }>} the seed file, relative to the project root
 */
export async function seed(config, { force = false } = {}) {
  checkTarget(config, { command: "db seed", force });
  const text = await readSeedFile(config);
  if (text === null) {
    throw new AcmeError("SEED_MISSING", `Seed file not found: ${displayPath(config, config.seedFile)}`);
  }
  return seedWithText(config, text);
}

/** @returns {Promise<string|null>} normalized contents, or null if there is no seed file */
async function readSeedFile(config) {
  try {
    await access(config.seedFile);
  } catch {
    return null;
  }
  return readNormalized(config.seedFile);
}

async function seedWithText(config, text) {
  const file = displayPath(config, config.seedFile);
  const { client } = await connect(config);
  try {
    await client.query("begin");
    try {
      await client.query(text);
      await client.query("commit");
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    }
    return { file };
  } catch (err) {
    if (err instanceof AcmeError) throw err;
    const message = isDatabaseError(err) ? formatSqlError(err, { text, file }) : describeError(err);
    throw new AcmeError("SEED_FAILED", message, { cause: err });
  } finally {
    await closeQuietly(client);
  }
}

/**
 * @typedef {{ type: "dropped" | "created", database: string }
 *   | { type: "seeded", file: string }
 *   | { type: "seed_skipped" }
 *   | import("./migrate.js").UpEvent} ResetEvent
 */

/**
 * Rebuilds the dev database: drop if it exists, create, migrate, seed. There
 * is no prompt here; confirming is the caller's job.
 *
 * Migration files are validated before anything is dropped.
 * @param {import("./config.js").Config} config
 * @param {{ force?: boolean, onEvent?: (event: ResetEvent) => void }} [opts]
 * @returns {Promise<{ dropped: boolean, applied: string[], seeded: boolean }>}
 */
export async function reset(config, { force = false, onEvent = () => {} } = {}) {
  const { database } = checkTarget(config, { command: "db reset", force, destructive: true });
  const files = await discoverMigrations(config.migrationsDir);
  const seedText = await readSeedFile(config);

  const { dropped } = await dropDatabaseUnchecked(config, database);
  if (dropped) onEvent({ type: "dropped", database });
  await createDatabaseUnchecked(config, database);
  onEvent({ type: "created", database });

  const { applied } = await upWithFiles(config, files, { onEvent });

  if (seedText === null) {
    onEvent({ type: "seed_skipped" });
    return { dropped, applied, seeded: false };
  }
  const { file } = await seedWithText(config, seedText);
  onEvent({ type: "seeded", file });
  return { dropped, applied, seeded: true };
}
