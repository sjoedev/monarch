import type pg from "pg";
import { displayPath, type Config } from "./config.ts";
import { NAME } from "./constants.ts";
import {
  acquireLock,
  closeQuietly,
  connect,
  ensureTable,
  insertApplied,
  readApplied,
  releaseLock,
  resolveTable,
  type AppliedRow,
  type ResolvedTable,
} from "./db.ts";
import { MonarchError, describeError, formatSqlError, isDatabaseError } from "./errors.ts";
import { discoverMigrations, type MigrationFile } from "./files.ts";

export interface MigrationStatus {
  id: string;
  name: string;
  stem: string;
  /** Absolute path. */
  path: string;
  state: "applied" | "pending";
  appliedAt?: Date;
}

/** Something wrong with the history that stops `up`. */
export type Problem =
  | { kind: "changed" | "missing"; id: string; stem: string; detail: string }
  | { kind: "out_of_order"; id: string; stem: string; detail: string; latestApplied: string };

export interface Status {
  migrations: MigrationStatus[];
  problems: Problem[];
}

export interface Plan extends Status {
  /** Migrations to apply, in ID order. */
  pending: MigrationFile[];
}

export type UpEvent =
  { type: "waiting_for_lock" } | { type: "applied"; stem: string } | { type: "failed"; stem: string; error: unknown };

export interface UpOptions {
  /** Stop after this migration ID. */
  to?: string;
  onEvent?: (event: UpEvent) => void;
}

export interface UpResult {
  /** Stems of the migrations applied by this run. */
  applied: string[];
  /** Set when `to` named a migration that was already applied. */
  alreadyApplied?: string;
}

/** The history is inconsistent: edited or deleted migrations (`DRIFT`), or ones out of order (`OUT_OF_ORDER`). */
export class HistoryError extends MonarchError {
  readonly problems: readonly Problem[];

  constructor(problems: readonly Problem[]) {
    const drift = problems.some((p) => p.kind !== "out_of_order");
    super(drift ? "DRIFT" : "OUT_OF_ORDER", problems.map(explain).join("\n\n"));
    this.problems = problems;
  }
}

/** A migration failed. Earlier ones in the run stay applied. */
export class MigrationFailedError extends MonarchError {
  /** Stems applied before the failure. */
  readonly applied: readonly string[];
  /** Stem of the migration that failed. */
  readonly failed: string;
  /** How many pending migrations were not attempted. */
  readonly remaining: number;

  constructor(
    message: string,
    details: { applied: readonly string[]; failed: string; remaining: number },
    options: ErrorOptions,
  ) {
    super("MIGRATION_FAILED", message, options);
    this.applied = details.applied;
    this.failed = details.failed;
    this.remaining = details.remaining;
  }
}

/** The statement of a no-transaction migration ran, but recording it failed. */
class UnrecordedError extends Error {
  constructor(cause: unknown) {
    super("Recording the migration failed.", { cause });
  }
}

const stemOf = (id: string, name: string) => (name ? `${id}-${name}` : id);
const day = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Compares migration files with the rows of the migrations table. Pure: no
 * I/O, so every rule can be unit tested.
 * @param files in ID order
 */
export function plan(files: readonly MigrationFile[], rows: readonly AppliedRow[]): Plan {
  const byId = new Map(files.map((f) => [f.id, f]));
  const applied = new Map(rows.map((r) => [r.id, r]));
  const maxApplied = rows.reduce((max, r) => (r.id > max ? r.id : max), "");

  const problems: Problem[] = [];
  for (const row of rows) {
    const file = byId.get(row.id);
    if (!file) {
      problems.push({
        kind: "missing",
        id: row.id,
        stem: stemOf(row.id, row.name),
        detail: `applied ${day(row.applied_at)}, file not found`,
      });
    } else if (file.checksum !== row.checksum) {
      problems.push({
        kind: "changed",
        id: row.id,
        stem: file.stem,
        detail: `applied ${day(row.applied_at)}, file edited since`,
      });
    }
  }

  const pending = files.filter((f) => !applied.has(f.id));
  for (const file of pending) {
    if (file.id < maxApplied) {
      problems.push({
        kind: "out_of_order",
        id: file.id,
        stem: file.stem,
        detail: `older than latest applied ${maxApplied}`,
        latestApplied: maxApplied,
      });
    }
  }
  const order = { missing: 0, changed: 1, out_of_order: 2 };
  problems.sort((a, b) => order[a.kind] - order[b.kind] || (a.id < b.id ? -1 : 1));

  const migrations = files.map((file): MigrationStatus => {
    const row = applied.get(file.id);
    const { id, name, stem, path } = file;
    return row
      ? { id, name, stem, path, state: "applied", appliedAt: row.applied_at }
      : { id, name, stem, path, state: "pending" };
  });
  return { migrations, problems, pending };
}

/**
 * Reports the state of every migration. Read-only: takes no lock and never
 * creates the table.
 */
export async function status(config: Config): Promise<Status> {
  const files = await discoverMigrations(config.migrationsDir);
  const { client } = await connect(config);
  try {
    const table = await resolveTable(client, config.table);
    const { migrations, problems } = plan(files, await readApplied(client, table));
    return { migrations, problems };
  } finally {
    await closeQuietly(client);
  }
}

/** Explains a problem in full, with what to do about it. */
function explain(problem: Problem): string {
  switch (problem.kind) {
    case "changed":
      return (
        `Changed migration: ${problem.stem} was edited after it was applied (${problem.detail}). ` +
        "Applied migrations are immutable: restore the file, and put the change in a new migration."
      );
    case "missing":
      return (
        `Missing migration: ${problem.stem} is recorded as applied (${problem.detail}). ` +
        "Applied migrations cannot be deleted: restore the file."
      );
    case "out_of_order": {
      const slug = problem.stem.slice(problem.id.length + 1);
      return (
        `Out-of-order migration: ${problem.stem} is older than the latest\n` +
        `applied migration (${problem.latestApplied}). Rename it with a newer timestamp,\n` +
        `for example by moving its contents into a file from \`${NAME} new${slug ? ` ${slug}` : ""}\`.\n` +
        `In dev, then run \`${NAME} db reset\`.`
      );
    }
  }
}

/** Runs one migration inside its own transaction and records it. */
async function applyTransactional(client: pg.Client, table: ResolvedTable, migration: MigrationFile): Promise<void> {
  await client.query("begin");
  try {
    await client.query(migration.text);
    await insertApplied(client, table, migration);
    await client.query("commit");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  }
}

/** Runs a migration with no transaction, then records it on its own. */
async function applyUnwrapped(client: pg.Client, table: ResolvedTable, migration: MigrationFile): Promise<void> {
  await client.query(migration.text);
  try {
    await insertApplied(client, table, migration);
  } catch (err) {
    throw new UnrecordedError(err);
  }
}

/**
 * Applies pending migrations in ID order, one transaction each, while holding
 * an advisory lock. Everything is validated before the first statement runs.
 *
 * Throws a `HistoryError` (`DRIFT` or `OUT_OF_ORDER`) when history is
 * inconsistent, or a `MigrationFailedError` when a migration fails.
 */
export async function up(config: Config, options: UpOptions = {}): Promise<UpResult> {
  const files = await discoverMigrations(config.migrationsDir);
  return upWithFiles(config, files, options);
}

/** `up` for callers that have already discovered the files. */
export async function upWithFiles(
  config: Config,
  files: readonly MigrationFile[],
  { to, onEvent = () => {} }: UpOptions,
): Promise<UpResult> {
  let target: MigrationFile | undefined;
  if (to !== undefined) {
    if (!/^\d{14}$/.test(to)) {
      throw new MonarchError("USAGE", `--to takes a 14-digit migration ID, not ${JSON.stringify(to)}.`);
    }
    target = files.find((f) => f.id === to);
    if (!target) {
      throw new MonarchError(
        "USAGE",
        `No migration file with ID ${to} in ${displayPath(config, config.migrationsDir)}.`,
      );
    }
  }

  const { client } = await connect(config);
  let table: ResolvedTable | undefined;
  try {
    table = await resolveTable(client, config.table);
    await acquireLock(client, table, () => onEvent({ type: "waiting_for_lock" }));

    // After the lock, so the timeout bounds migration statements and not the
    // wait for another `up`.
    if (config.lockTimeout) {
      try {
        await client.query("select set_config('lock_timeout', $1, false)", [config.lockTimeout]);
      } catch (err) {
        throw new MonarchError(
          "CONFIG_INVALID",
          `Invalid lockTimeout ${JSON.stringify(config.lockTimeout)}: ${describeError(err)}`,
        );
      }
    }

    await ensureTable(client, table);
    const rows = await readApplied(client, table);
    const { problems, pending: allPending } = plan(files, rows);
    if (problems.length > 0) throw new HistoryError(problems);

    let pending = allPending;
    if (target) {
      const targetId = target.id;
      if (rows.some((r) => r.id === targetId)) return { applied: [], alreadyApplied: target.stem };
      pending = allPending.slice(0, allPending.findIndex((f) => f.id === targetId) + 1);
    }

    const applied: string[] = [];
    for (const migration of pending) {
      try {
        if (migration.noTransaction) await applyUnwrapped(client, table, migration);
        else await applyTransactional(client, table, migration);
      } catch (err) {
        const cause = err instanceof UnrecordedError ? err.cause : err;
        onEvent({ type: "failed", stem: migration.stem, error: cause });
        throw migrationFailure(config, migration, err, { applied, remaining: pending.length - applied.length - 1 });
      }
      applied.push(migration.stem);
      onEvent({ type: "applied", stem: migration.stem });
    }
    return { applied };
  } finally {
    if (table) await releaseLock(client, table);
    await closeQuietly(client);
  }
}

function migrationFailure(
  config: Config,
  migration: MigrationFile,
  err: unknown,
  progress: { applied: readonly string[]; remaining: number },
): MigrationFailedError {
  const unrecorded = err instanceof UnrecordedError;
  const cause = unrecorded ? err.cause : err;
  let message = isDatabaseError(cause)
    ? formatSqlError(cause, { text: migration.text, file: displayPath(config, migration.path) })
    : describeError(cause);
  if (unrecorded) {
    message +=
      `\nThe statement in ${migration.stem} ran, but recording it failed. ` +
      "The change is applied but not recorded; fix the cause and run `up` again " +
      "(the migration must be safe to run twice).";
  }
  return new MigrationFailedError(message, { ...progress, failed: migration.stem }, { cause });
}
