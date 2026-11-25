import { access } from "node:fs/promises";
import type pg from "pg";
import {
  describeConnection,
  displayPath,
  hostFromUrl,
  requireConnectionString,
  withDatabase,
  type Config,
  type ConnectionInfo,
} from "./config.ts";
import { CONFIG_FILE, PROTECTED_DATABASES } from "./constants.ts";
import { closeQuietly, connect, connectTo, ConnectionError, quoteIdent, type Connection } from "./db.ts";
import { MonarchError, describeError, formatSqlError, hasErrnoCode, isDatabaseError } from "./errors.ts";
import { discoverMigrations, readNormalized } from "./files.ts";
import { upWithFiles, type UpEvent } from "./migrate.ts";

export interface AdminOptions {
  /** Run even if the host is not in `allowedHosts`. */
  force?: boolean;
}

export type ResetEvent =
  | { type: "dropped" | "created"; database: string }
  | { type: "seeded"; file: string }
  | { type: "seed_skipped" }
  | UpEvent;

export interface ResetOptions extends AdminOptions {
  onEvent?: (event: ResetEvent) => void;
}

export interface ResetResult {
  /** False when the database did not exist yet. */
  dropped: boolean;
  /** Stems of the migrations applied. */
  applied: string[];
  seeded: boolean;
}

export interface CheckTargetOptions extends AdminOptions {
  /** Shown in messages, such as `db drop`. */
  command: string;
  /** Also refuse system databases, even with `force`. */
  destructive?: boolean;
}

/**
 * Whether a host is local enough for the dev commands. An empty host or one
 * starting with `/` is a Unix socket and always allowed.
 */
export function isHostAllowed(host: string, allowedHosts: readonly string[]): boolean {
  if (host === "" || host.startsWith("/")) return true;
  return allowedHosts.includes(host);
}

/**
 * Checks that a dev command may touch the configured database, and returns
 * what it will touch. Throws `HOST_NOT_ALLOWED` for a host off the allowlist
 * (unless `force`) and `PROTECTED_DATABASE` for a system database when
 * `destructive`, even with `force`.
 */
export function checkTarget(
  config: Config,
  { command, force = false, destructive = false }: CheckTargetOptions,
): ConnectionInfo {
  const connectionString = requireConnectionString(config);
  const connection = describeConnection(connectionString);
  if (destructive && PROTECTED_DATABASES.includes(connection.database)) {
    throw new MonarchError(
      "PROTECTED_DATABASE",
      `Refusing to run \`${command}\` against ${connection.database}: it is a system database.`,
    );
  }
  const host = hostFromUrl(connectionString);
  if (!force && !isHostAllowed(host, config.allowedHosts)) {
    throw new MonarchError(
      "HOST_NOT_ALLOWED",
      `Refusing to run \`${command}\` against ${host}: host is not in\n` +
        `allowedHosts (${config.allowedHosts.join(", ")}). db commands are for local\n` +
        `databases. Add the host to allowedHosts in ${CONFIG_FILE}, or pass --force.`,
    );
  }
  return connection;
}

/** Connects to the maintenance database (`postgres`, falling back to `template1` when that does not exist). */
async function connectMaintenance(connectionString: string): Promise<Connection> {
  try {
    return await connectTo(withDatabase(connectionString, "postgres"));
  } catch (err) {
    if (!(err instanceof ConnectionError) || err.pgCode !== "3D000") throw err;
    return connectTo(withDatabase(connectionString, "template1"));
  }
}

async function databaseExists(client: pg.Client, database: string): Promise<boolean> {
  const { rows } = await client.query("select 1 from pg_database where datname = $1", [database]);
  return rows.length > 0;
}

/** Creates the database named in the connection string. */
export async function createDatabase(
  config: Config,
  { force = false }: AdminOptions = {},
): Promise<{ database: string }> {
  const { database } = checkTarget(config, { command: "db create", force });
  return createDatabaseUnchecked(config, database);
}

async function createDatabaseUnchecked(config: Config, database: string): Promise<{ database: string }> {
  const { client } = await connectMaintenance(requireConnectionString(config));
  try {
    const exists = () => new MonarchError("DB_EXISTS", `Database ${database} already exists.`);
    if (await databaseExists(client, database)) throw exists();
    try {
      await client.query(`create database ${quoteIdent(database)}`);
    } catch (err) {
      if (isDatabaseError(err) && err.code === "42P04") throw exists(); // created by someone else meanwhile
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
 */
export async function dropDatabase(
  config: Config,
  { force = false }: AdminOptions = {},
): Promise<{ database: string; dropped: boolean }> {
  const { database } = checkTarget(config, { command: "db drop", force, destructive: true });
  return dropDatabaseUnchecked(config, database);
}

async function dropDatabaseUnchecked(
  config: Config,
  database: string,
): Promise<{ database: string; dropped: boolean }> {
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
 * @returns the seed file, relative to the project root
 */
export async function seed(config: Config, { force = false }: AdminOptions = {}): Promise<{ file: string }> {
  checkTarget(config, { command: "db seed", force });
  const text = await readSeedFile(config);
  if (text === null) {
    throw new MonarchError("SEED_MISSING", `Seed file not found: ${displayPath(config, config.seedFile)}`);
  }
  return seedWithText(config, text);
}

/** @returns normalized contents, or null if there is no seed file */
async function readSeedFile(config: Config): Promise<string | null> {
  try {
    await access(config.seedFile);
  } catch (err) {
    if (hasErrnoCode(err, "ENOENT")) return null;
    throw err;
  }
  return readNormalized(config.seedFile);
}

async function seedWithText(config: Config, text: string): Promise<{ file: string }> {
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
    if (err instanceof MonarchError) throw err;
    const message = isDatabaseError(err) ? formatSqlError(err, { text, file }) : describeError(err);
    throw new MonarchError("SEED_FAILED", message, { cause: err });
  } finally {
    await closeQuietly(client);
  }
}

/**
 * Rebuilds the dev database: drop if it exists, create, migrate, seed. There
 * is no prompt here; confirming is the caller's job.
 *
 * Migration files are validated before anything is dropped.
 */
export async function reset(
  config: Config,
  { force = false, onEvent = () => {} }: ResetOptions = {},
): Promise<ResetResult> {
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
