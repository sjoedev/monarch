import { displayPath } from "./config.js";
import {
  acquireLock,
  closeQuietly,
  connect,
  ensureTable,
  insertApplied,
  readApplied,
  releaseLock,
  resolveTable,
} from "./db.js";
import { AcmeError, describeError, formatSqlError, isDatabaseError } from "./errors.js";
import { discoverMigrations } from "./files.js";

/**
 * @typedef {object} MigrationStatus
 * @property {string} id
 * @property {string} name
 * @property {string} stem
 * @property {string} path
 * @property {"applied"|"pending"} state
 * @property {Date} [appliedAt]
 *
 * @typedef {object} Problem
 * @property {"changed"|"missing"|"out_of_order"} kind
 * @property {string} id
 * @property {string} stem
 * @property {string} detail
 *
 * @typedef {object} Status
 * @property {MigrationStatus[]} migrations
 * @property {Problem[]} problems
 */

const stemOf = (id, name) => (name ? `${id}-${name}` : id);
const day = (date) => date.toISOString().slice(0, 10);

/**
 * Compares migration files with the rows of the migrations table. Pure: no
 * I/O, so every rule can be unit tested.
 * @param {import("./files.js").MigrationFile[]} files in ID order
 * @param {import("./db.js").AppliedRow[]} rows
 * @returns {Status & { pending: import("./files.js").MigrationFile[] }}
 */
export function plan(files, rows) {
  const byId = new Map(files.map((f) => [f.id, f]));
  const applied = new Map(rows.map((r) => [r.id, r]));
  const maxApplied = rows.reduce((max, r) => (r.id > max ? r.id : max), "");

  /** @type {Problem[]} */
  const problems = [];
  for (const row of rows) {
    const file = byId.get(row.id);
    const stem = stemOf(row.id, row.name);
    if (!file) {
      problems.push({
        kind: "missing",
        id: row.id,
        stem,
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
      });
    }
  }
  const order = { missing: 0, changed: 1, out_of_order: 2 };
  problems.sort((a, b) => order[a.kind] - order[b.kind] || (a.id < b.id ? -1 : 1));

  const migrations = files.map((f) => ({
    id: f.id,
    name: f.name,
    stem: f.stem,
    path: f.path,
    state: applied.has(f.id) ? "applied" : "pending",
    ...(applied.has(f.id) ? { appliedAt: applied.get(f.id).applied_at } : {}),
  }));
  return { migrations, problems, pending };
}

/**
 * Reports the state of every migration. Read-only: takes no lock and never
 * creates the table.
 * @param {import("./config.js").Config} config
 * @returns {Promise<Status>}
 */
export async function status(config) {
  const files = await discoverMigrations(config.migrationsDir);
  const { client } = await connect(config);
  try {
    const table = await resolveTable(client, config.table);
    const rows = await readApplied(client, table);
    const { migrations, problems } = plan(files, rows);
    return { migrations, problems };
  } finally {
    await closeQuietly(client);
  }
}

/**
 * Explains a problem in full, with what to do about it.
 * @param {Problem} problem
 */
function explain(problem) {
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
      const latest = /latest applied (\d+)/.exec(problem.detail)?.[1];
      const named = problem.stem.length > problem.id.length;
      const slug = named ? problem.stem.slice(problem.id.length + 1) : "";
      return (
        `Out-of-order migration: ${problem.stem} is older than the latest\n` +
        `applied migration (${latest}). Rename it with a newer timestamp,\n` +
        `for example by moving its contents into a file from \`acme new${slug ? ` ${slug}` : ""}\`.\n` +
        "In dev, then run `acme db reset`."
      );
    }
  }
}

/**
 * @param {Problem[]} problems
 * @returns {AcmeError}
 */
function problemsError(problems) {
  const drift = problems.some((p) => p.kind !== "out_of_order");
  const message = problems.map(explain).join("\n\n");
  return new AcmeError(drift ? "DRIFT" : "OUT_OF_ORDER", message, { problems });
}

/** Runs one migration inside its own transaction and records it. */
async function applyTransactional(client, table, migration) {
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
async function applyUnwrapped(client, table, migration) {
  await client.query(migration.text);
  try {
    await insertApplied(client, table, migration);
  } catch (err) {
    err.unrecorded = true;
    throw err;
  }
}

/**
 * @typedef {{ type: "waiting_for_lock" } | { type: "applied", stem: string } | { type: "failed", stem: string, error: Error }} UpEvent
 */

/**
 * Applies pending migrations in ID order, one transaction each, while holding
 * an advisory lock. Everything is validated before the first statement runs.
 *
 * Throws `AcmeError` with code `DRIFT` or `OUT_OF_ORDER` (carrying `problems`)
 * when history is inconsistent, or `MIGRATION_FAILED` (carrying `applied`,
 * `failed` and `remaining`) when a migration fails.
 * @param {import("./config.js").Config} config
 * @param {{ to?: string, onEvent?: (event: UpEvent) => void }} [opts]
 * @returns {Promise<{ applied: string[], alreadyApplied?: string }>}
 */
export async function up(config, { to, onEvent = () => {} } = {}) {
  const files = await discoverMigrations(config.migrationsDir);
  return upWithFiles(config, files, { to, onEvent });
}

/**
 * `up` for callers that have already discovered the files.
 * @param {import("./config.js").Config} config
 * @param {import("./files.js").MigrationFile[]} files
 * @param {{ to?: string, onEvent?: (event: UpEvent) => void }} opts
 */
export async function upWithFiles(config, files, { to, onEvent = () => {} }) {
  let target;
  if (to !== undefined) {
    if (!/^\d{14}$/.test(to)) {
      throw new AcmeError("USAGE", `--to takes a 14-digit migration ID, not ${JSON.stringify(to)}.`);
    }
    target = files.find((f) => f.id === to);
    if (!target) {
      throw new AcmeError("USAGE", `No migration file with ID ${to} in ${displayPath(config, config.migrationsDir)}.`);
    }
  }

  const { client } = await connect(config);
  let table;
  try {
    table = await resolveTable(client, config.table);
    await acquireLock(client, table, () => onEvent({ type: "waiting_for_lock" }));

    // After the lock, so the timeout bounds migration statements and not the
    // wait for another `up`.
    if (config.lockTimeout) {
      try {
        await client.query("select set_config('lock_timeout', $1, false)", [config.lockTimeout]);
      } catch (err) {
        throw new AcmeError(
          "CONFIG_INVALID",
          `Invalid lockTimeout ${JSON.stringify(config.lockTimeout)}: ${describeError(err)}`,
        );
      }
    }

    await ensureTable(client, table);
    const rows = await readApplied(client, table);
    const { problems, pending: allPending } = plan(files, rows);
    if (problems.length > 0) throw problemsError(problems);

    let pending = allPending;
    if (target) {
      if (rows.some((r) => r.id === target.id)) {
        return { applied: [], alreadyApplied: target.stem };
      }
      pending = allPending.slice(0, allPending.findIndex((f) => f.id === target.id) + 1);
    }

    const applied = [];
    for (const migration of pending) {
      try {
        if (migration.noTransaction) await applyUnwrapped(client, table, migration);
        else await applyTransactional(client, table, migration);
      } catch (err) {
        onEvent({ type: "failed", stem: migration.stem, error: err });
        throw migrationFailure(config, migration, err, {
          applied,
          remaining: pending.length - applied.length - 1,
        });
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

/**
 * @param {import("./config.js").Config} config
 * @param {import("./files.js").MigrationFile} migration
 * @param {any} err
 * @param {{ applied: string[], remaining: number }} progress
 */
function migrationFailure(config, migration, err, { applied, remaining }) {
  let message = isDatabaseError(err)
    ? formatSqlError(err, { text: migration.text, file: displayPath(config, migration.path) })
    : describeError(err);
  if (err.unrecorded) {
    message +=
      `\nThe statement in ${migration.stem} ran, but recording it failed. ` +
      "The change is applied but not recorded; fix the cause and run `up` again " +
      "(the migration must be safe to run twice).";
  }
  return new AcmeError("MIGRATION_FAILED", message, {
    applied,
    failed: migration.stem,
    remaining,
    cause: err,
  });
}
