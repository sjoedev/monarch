# Monarch — Postgres Migration Tool Design Doc

## Overview

Monarch is a forward-only SQL migration CLI for Node.js projects on Postgres. It installs as a devDependency and works with no configuration when a project has `db/migrations/` and `DATABASE_URL` in `.env`. It is published as `@sjoedev/monarch`; the binary is `monarch`.

This doc is the build spec. Every decision in it is settled unless it is listed under Open questions at the end.

### Principles

- **Forward only, everywhere.** There are no down migrations. Problems are fixed with a new migration.
- **Dev databases are disposable.** Local databases are dropped and rebuilt from migrations plus `seed.sql`, never rolled back.
- **Applied migrations are immutable.** The tool stores a checksum per migration and refuses to run when an applied file has changed or gone missing.
- **History is linear.** A pending migration older than the newest applied one is an error, not something to run silently.
- **Zero config for the common case.** Every setting has a default; `monarch.json` is optional.
- **Minimal dependencies.** `pg` is the only runtime dependency. Everything else uses Node 22+ built-ins.

### Goals

- Apply plain `.sql` migration files in order, one transaction per migration, recording each in a table in the database.
- Detect drift (edited or deleted applied migrations) and out-of-order migrations before applying anything.
- Stay safe when several processes run `up` at once.
- Give dev a one-command rebuild: drop, create, migrate, seed.
- Refuse to run destructive dev commands against non-local hosts unless forced.
- Expose the same operations as a small JS API for tests and scripts.

### Non-goals

- Down or rollback migrations, in any environment.
- Databases other than Postgres.
- Adopting an existing database (baselining). The tool assumes it starts from an empty database.
- Repeatable migrations, JS or TS migrations, templating, or SQL parsing and statement splitting.
- A `--url` flag. Connection strings come only from the environment or `.env`.

## Project layout and migration files

Migrations are plain SQL files named `<id>-<name>.sql`, where the ID is a 14-digit UTC timestamp. They live in `<dir>/migrations/`, and `dir` defaults to `db`.

```
my-app/
  db/
    migrations/
      20261101120000-create-users.sql
      20261110093015-add-orders.sql
      20261118170422.sql    (unnamed: the name is optional)
    seed.sql            (optional)
  monarch.json             (optional)
  .env                  (optional)
  package.json
```

### Filenames and IDs

- Filename pattern: `^(\d{14})(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?\.sql$`. The `-<name>` part is optional.
- The ID is `YYYYMMDDHHMMSS` in UTC. Fixed width means a plain string sort is the same as a chronological sort.
- The name, when present, is a slug: lowercase ASCII letters, digits, and single hyphens. `20261118170422.sql` is a valid unnamed migration.
- The stem is the filename without `.sql`: `20261101120000-create-users`, or `20261118170422` when unnamed. Output shows the stem. The database and `--to` use the ID alone.

### Slugging names for `monarch new`

1. If there's no name argument, or it's an empty string, the file is unnamed (`<id>.sql`). Skip the remaining steps.
2. Lowercase the input.
3. Replace every run of characters outside `[a-z0-9]` with a single `-`.
4. Trim leading and trailing `-`.
5. If a non-empty argument slugs to nothing, such as `monarch new "!!!"`, that's a usage error. It's more likely a typo than a choice to leave the file unnamed.

Examples: `monarch new "Add Users Table!"` creates `20261125143000-add-users-table.sql`. `monarch new` with no name creates `20261125143000.sql`.

### Discovery rules

- Only the top level of `<dir>/migrations/` is read. Subdirectories are ignored.
- Files not ending in `.sql` are ignored, such as `.gitkeep` or a README.
- A `.sql` file that doesn't match the pattern is an **error**, so a typo can't be silently skipped.
- Two files with the same ID are an **error**.
- A missing migrations directory is an error for every command except `new`, which creates it.
- All file errors are reported before connecting to the database.

### Content normalization and checksums

Every migration and seed file is normalized the same way before it is hashed or executed:

1. Read as UTF-8.
2. Strip a leading BOM (`﻿`).
3. Convert `\r\n` and lone `\r` to `\n`.

The checksum is the lowercase hex SHA-256 of the normalized text (`node:crypto`). Normalizing stops Windows checkouts from reporting false drift.

### Seed file

`<dir>/seed.sql` is optional and holds dev data only. Only the `db seed` and `db reset` commands run it, and both are dev-only (see Safety).

## Configuration

Every setting is optional. CLI flags override `monarch.json`, which overrides the defaults. The connection string is never stored in config: it comes from a real environment variable first, then from `.env`.

### Settings

| Key (`monarch.json`) | CLI flag                 | Default                             | Meaning                                                                                 |
| -------------------- | ------------------------ | ----------------------------------- | --------------------------------------------------------------------------------------- |
| `dir`                | `--dir <path>`           | `"db"`                              | Base folder. Migrations live in `<dir>/migrations/`, the seed file at `<dir>/seed.sql`. |
| `table`              | `--table <name>`         | `"monarch_migrations"`              | Migrations table. May include a schema: `"ops.monarch_migrations"`.                     |
| `envFile`            | `--env-file <path>`      | `".env"`                            | Dotenv file to read. A missing file is not an error.                                    |
| `urlEnv`             | `--url-env <NAME>`       | `"DATABASE_URL"`                    | Name of the variable holding the connection string.                                     |
| `allowedHosts`       | none                     | `["localhost", "127.0.0.1", "::1"]` | Hosts the `db` commands may touch (see Safety). Config only, on purpose.                |
| `lockTimeout`        | `--lock-timeout <value>` | unset                               | Postgres `lock_timeout` for migrations, such as `"5s"`. Unset means wait indefinitely.  |

Other global flags:

- `--config <path>` reads a config file other than `./monarch.json`. A missing file given explicitly is an error; a missing default `./monarch.json` is not.
- `--force` lets `db` commands run against hosts outside `allowedHosts`.
- `--yes` skips the confirmation prompt on `db drop` and `db reset`.
- `--help` and `--version`.

### Example `monarch.json`

```json
{
  "dir": "database",
  "table": "ops.monarch_migrations",
  "envFile": ".env.local",
  "urlEnv": "APP_DATABASE_URL",
  "allowedHosts": ["localhost", "127.0.0.1", "::1", "db"],
  "lockTimeout": "5s"
}
```

### Paths

- The project root is the current working directory. npm scripts and `npx` run from the package root.
- Relative paths in `monarch.json` resolve against the directory holding `monarch.json`.
- Relative paths in CLI flags resolve against the current working directory.

### Validation

- Invalid JSON is an error that names the file.
- Unknown keys are an error, so typos don't fail silently.
- Wrong types are errors, such as a non-array `allowedHosts`.
- `table` must be one identifier or `schema.identifier`, each part matching `^[A-Za-z_][A-Za-z0-9_]*$`. Parts are still quoted with `escapeIdentifier` when used.

### Resolving the connection string

1. If `process.env[urlEnv]` is set and non-empty, use it.
2. Otherwise, if `envFile` exists, parse it with `util.parseEnv()` and use the value of `urlEnv`.
3. Otherwise, fail with: `DATABASE_URL is not set (checked the environment and .env).` The message uses the configured name and path.

The tool does **not** write parsed values into `process.env`; it reads only the one variable it needs. Real environment variables always win, so production platforms that inject `DATABASE_URL` need no `.env` file.

The connection string goes to `pg` unchanged, including SSL parameters such as `sslmode`. Commands that need no database (`new`, `--help`) don't resolve it.

### Never print secrets

Wherever the connection is shown, print only `user@host:port/database`. Never print the password or the full URL, including inside error messages.

## Migrations table

State lives in one table, `monarch_migrations` by default, with one row per applied migration. `up` creates it on first use.

```sql
create table if not exists monarch_migrations (
  id          text primary key,         -- '20261101120000'
  name        text not null,            -- 'create-users', or '' when unnamed
  checksum    text not null,            -- sha256 hex of normalized file
  applied_at  timestamptz not null default now()
);
```

### Rules

- Always use the fully quoted name in queries, such as `"ops"."monarch_migrations"`. A migration that changes `search_path` then can't break the tool's own bookkeeping.
- With a schema-qualified name, `up` runs `create schema if not exists` for that schema before creating the table.
- Only `up` and `db reset` create the schema and table, after taking the advisory lock.
- `status` is read-only. If the table doesn't exist, every migration counts as pending.
- A transactional migration inserts its row inside its own transaction. A no-transaction migration inserts its row right after its statement succeeds.
- Rows are only ever inserted. The tool never updates or deletes them.

## Commands

There are eight commands: four for migrations and four dev-only `db` commands.

| Command                    | Needs DB | Dev-only guard | Takes lock | Purpose                                      |
| -------------------------- | -------- | -------------- | ---------- | -------------------------------------------- |
| `monarch ping`             | yes      | no             | no         | Test connection settings                     |
| `monarch status [--check]` | yes      | no             | no         | Show applied, pending and problem migrations |
| `monarch new [name]`       | no       | no             | no         | Create a migration file                      |
| `monarch up [--to <id>]`   | yes      | no             | yes        | Apply pending migrations                     |
| `monarch db create`        | yes      | yes            | no         | Create the database                          |
| `monarch db drop`          | yes      | yes            | no         | Drop the database                            |
| `monarch db seed`          | yes      | yes            | no         | Run `seed.sql`                               |
| `monarch db reset`         | yes      | yes            | yes        | Drop if it exists, create, migrate, seed     |

An unknown command or flag, or a missing argument, prints usage to stderr and exits with code 2.

### `monarch ping`

Connects and runs `select current_database(), current_user, current_setting('server_version')`.

```
$ monarch ping
Connected to app@localhost:5432/app_dev (PostgreSQL 17.2) ✅
```

On failure, it prints the redacted target and the `pg` error, then exits 1.

### `monarch status [--check]`

Reads files and the migrations table and prints one line per migration in ID order, followed by any problems. It is read-only and takes no lock.

```
$ monarch status
20261101120000-create-users   applied  2026-11-01 12:03:11Z
20261110093015-add-orders     applied  2026-11-10 09:31:47Z
20261125143000-add-index      pending

2 applied, 1 pending
```

Problems are listed after the table and make the command exit 1:

- **changed**: an applied migration's file checksum differs from the stored one.
- **missing**: a row exists in the table with no matching file.
- **out of order**: a pending migration's ID is lower than the highest applied ID.

```
Problems:
  changed       20261110093015-add-orders (applied 2026-11-10, file edited since)
  out of order  20261105080000-add-tags (older than latest applied 20261110093015)
```

Exit codes: 1 if there are problems, 0 otherwise. With `--check`, pending migrations also exit 1, which is useful as a CI gate.

### `monarch new [name]`

1. Slug the name (see Project layout). With no name, the file is unnamed: `<id>.sql`.
2. Build the ID from the current UTC time. If that ID already exists, add one second until it's unique.
3. Create `<dir>/migrations/` if it's missing.
4. Write the file with exclusive-create (`flag: 'wx'`), so nothing is ever overwritten.
5. Print the relative path: `Created db/migrations/20261125143000-add-users-table.sql` (or `.../20261125143000.sql`).

New files start with this template:

```sql
-- 20261125143000-add-users-table
-- Runs in a transaction. To opt out, add a line reading exactly:
--   -- monarch:no-transaction
-- to this header. Opted-out files must contain a single statement.

```

`new` never connects to the database and never needs the connection string.

### `monarch up [--to <id>]`

Applies every pending migration in ID order. `--to <id>` stops after that migration. The full algorithm is in Execution semantics.

- `--to` takes the 14-digit ID only.
- An ID with no matching file is a usage error (exit 2).
- An ID that is already applied prints `<stem> is already applied. Nothing to do.` and exits 0.

Output:

```
$ monarch up
20261101120000-create-users applied ✅
20261110093015-add-orders applied ✅
20261125143000-add-index ERROR ❌

error: column "user_id" does not exist
  at db/migrations/20261125143000-add-index.sql:3:28

  3 | create index on orders (user_id);
    |                         ^

2 applied, 1 failed. Later migrations were not attempted.
```

- With nothing pending, it prints `Nothing to apply. Database is up to date.` and exits 0.
- On success it ends with `N applied.`
- Migrations applied before a failure stay applied. That is the forward-only model.

### `monarch db create`

Connects to the maintenance database and runs `create database <name>`, where the name is the database in the connection URL.

- The maintenance connection is the same URL with the database path replaced by `postgres`. If that connection fails with "database does not exist", retry with `template1`.
- If the database already exists, print `Database app_dev already exists.` and exit 1.

### `monarch db drop`

Runs `drop database if exists <name> with (force)` from the maintenance database. This needs Postgres 13+ and ends other sessions on that database.

- Asks for confirmation (see Safety).
- If the database doesn't exist, print `Database app_dev does not exist.` and exit 0.
- Always refuses `postgres`, `template0` and `template1`, even with `--force`.

### `monarch db seed`

Runs `<dir>/seed.sql` against the target database as a single transaction (`begin`, then the file, then `commit`, or `rollback` on error).

- A missing seed file is an error for this command.
- It does not check migration status first.
- Output: `Seeded from db/seed.sql ✅`, or the error formatted as in `up`.

### `monarch db reset`

Runs the full dev rebuild in one command, with one confirmation up front:

1. Drop the database if it exists.
2. Create it.
3. Run `up`, including creating the migrations table.
4. Run the seed if `seed.sql` exists. If it doesn't, print `No seed file, skipping.`

```
$ monarch db reset
This will DROP and recreate app_dev on localhost:5432. Continue? [y/N] y
Dropped app_dev
Created app_dev
20261101120000-create-users applied ✅
20261110093015-add-orders applied ✅
Seeded from db/seed.sql ✅
```

This replaces the earlier `db build` and `db rebuild` ideas. `reset` on a database that doesn't exist yet is a build.

## Execution semantics

`up` validates everything before applying anything. It then applies migrations one at a time, each in its own transaction, while holding a Postgres advisory lock.

### The `up` algorithm

1. Load config, resolve the connection string, and discover and validate migration files. Any file error stops here, before connecting.
2. Open **one** `pg.Client`, not a `Pool`, and use it for the whole run. Session advisory locks are tied to the connection.
3. Acquire the lock (see Concurrency).
4. If `lockTimeout` is set, run `select set_config('lock_timeout', $1, false)`. Do this _after_ taking the advisory lock, so the timeout applies to migration statements and not to waiting for another `up`.
5. Ensure the schema (if qualified) and the migrations table exist.
6. Read all rows from the migrations table.
7. Validate history and collect every problem before stopping (see Drift and Ordering). If there are any problems, print them all, apply nothing, and exit 1.
8. Compute the pending list in ID order. With `--to`, cut it after that ID.
9. Apply each pending migration as described below. Stop at the first failure.
10. In `finally`: unlock with `pg_advisory_unlock`, then `client.end()`.

### Transactions

Migrations are transactional by default. For each one:

```
BEGIN;
<normalized file contents, sent as one simple query>
INSERT INTO <table> (id, name, checksum) VALUES ($1, $2, $3);
COMMIT;
```

On any error: `ROLLBACK`, print the error, and stop. Migrations already committed stay applied.

Send the file contents with `client.query(text)` and **no parameters**. That uses Postgres's simple query protocol, which accepts many statements in one string. The tool never splits SQL.

Migration files must not contain their own `BEGIN`, `COMMIT` or `ROLLBACK`. Document this rule; don't try to detect it, because PL/pgSQL bodies contain `BEGIN`.

### The no-transaction directive

Some statements can't run inside a transaction, such as `CREATE INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY` and `VACUUM`. A migration opts out with a directive line in its leading comment block:

```sql
-- monarch:no-transaction
create index concurrently if not exists orders_user_id_idx on orders (user_id);
```

- **Detection:** scan lines from the top while each line is blank or starts with `--`. If any trimmed line equals `-- monarch:no-transaction` exactly, the migration is non-transactional. Stop scanning at the first SQL line.
- **Execution:** run the contents with no `BEGIN`. If it succeeds, insert the row as a separate autocommitted statement.
- **One statement per file.** Postgres runs a multi-statement simple query as one implicit transaction, so `CONCURRENTLY` fails if anything else shares the file. The tool doesn't enforce this, but documents it and puts it in the `new` template.
- **Partial failure:** if the statement succeeds but the insert fails (for example, the connection drops), the change is applied but not recorded. Write these migrations so they can run twice safely (`IF NOT EXISTS`). A failed `CREATE INDEX CONCURRENTLY` can leave an `INVALID` index behind; the fix is a forward migration or a manual drop.
- **Gotcha to document:** `ALTER TYPE ... ADD VALUE` works inside a transaction, but the new value can't be used until that transaction commits. Put any use of the new value in a later migration.

### Concurrency

Only one `up` (or the migrate step of `db reset`) may run per database and table at a time.

- Lock key: `select pg_try_advisory_lock(hashtext($1))` with `$1 = 'monarch:' + <fully qualified table name>`. Two tools with different tables in one database don't block each other.
- If the try fails, print `Waiting for another Monarch process to finish...` and call the blocking `pg_advisory_lock` with the same key.
- Read the applied rows only **after** the lock is held, so a run that waited sees what the other process applied.
- The lock is session-level and is released in `finally`. If the process dies, Postgres releases it when the connection closes.

### Drift checks

For every row in the migrations table:

- No file with that ID means **missing**.
- A file whose checksum differs from the row's means **changed**.

A changed name with the same ID and checksum isn't a problem; ignore it.

### Ordering

History is strictly linear. Let `maxApplied` be the highest applied ID. Any pending ID below `maxApplied` is **out of order**, and `up` refuses to run.

The error message tells the user what to do:

```
Out-of-order migration: 20261105080000-add-tags is older than the latest
applied migration (20261110093015). Rename it with a newer timestamp,
for example by moving its contents into a file from `monarch new add-tags`.
In dev, then run `monarch db reset`.
```

This usually happens when a branch merges late. Renaming is cheap because dev databases are disposable, and production keeps one linear history. There is no override flag.

## Safety

All four `db` commands are dev-only. They refuse to run unless the target host is on the `allowedHosts` list or `--force` is passed. `ping`, `status`, `new` and `up` are never guarded.

### Host allowlist

- Read the host with `new URL(connectionString).hostname`, lowercased. Strip the IPv6 brackets, so `[::1]` becomes `::1`.
- If the URL has a `host` query parameter (`?host=...`), use it instead.
- A host that is empty or starts with `/` is a Unix socket, so it's local and always allowed.
- Compare exactly against `allowedHosts`. No wildcards or DNS lookups.
- Default list: `["localhost", "127.0.0.1", "::1"]`. Docker Compose users add their service name, such as `"db"`.
- `allowedHosts` can only be set in `monarch.json`, which is committed. A production host never lands on the list by accident, and `--force` is the only one-off override.

Refusal message, exit 1:

```
Refusing to run `db drop` against prod-db.example.com: host is not in
allowedHosts (localhost, 127.0.0.1, ::1). db commands are for local
databases. Add the host to allowedHosts in monarch.json, or pass --force.
```

### Confirmation

`db drop` and `db reset` ask before dropping:

- **In a terminal** (`process.stdin.isTTY`): print `This will DROP <db> on <host>:<port>. Continue? [y/N]`. Only `y` or `yes`, in any case, continues. Anything else prints `Aborted.` and exits 1.
- **Not in a terminal** (CI, scripts): fail with exit 1 unless `--yes` is passed. A script then has to say `--yes` explicitly.
- `--yes` skips the prompt in both cases. `--force` does **not** imply `--yes`.

### Hard stops

- `db drop` and `db reset` always refuse `postgres`, `template0` and `template1` as the target database, even with `--force`.
- `db create` and `db drop` run against the maintenance database, never the target database itself.

## Output, errors and exit codes

Normal output goes to stdout and errors to stderr. Every failure exits non-zero, so CI and deploy scripts stop.

### Exit codes

| Code | Meaning                                                                                                                                             |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success, including "nothing to apply"                                                                                                               |
| 1    | Failure: config, connection, migration or seed SQL, drift, out of order, guard refusal, aborted prompt, or `status --check` with pending migrations |
| 2    | Usage error: unknown command or flag, missing argument, bad `--to` ID, a non-empty name that slugs to nothing                                       |

### Output style

- Progress lines follow the agreed format: `<stem> applied ✅` and `<stem> ERROR ❌`.
- No colors in v1, so there's no TTY detection or `NO_COLOR` handling to write.
- Timestamps print in UTC ISO format, trimmed to seconds: `2026-11-01 12:03:11Z`.
- The connection is always shown redacted as `user@host:port/database`.

### Formatting SQL errors

When `pg` throws a database error, print, in this order:

1. `error: <message>`
2. `  at <relative file path>:<line>:<col>`, when the error has a `position`
3. The offending line with a caret under the column
4. `detail: <detail>` and `hint: <hint>`, when present
5. Postgres's SQLSTATE `code` in brackets at the end of the message line, such as `[42703]`

`error.position` is a 1-based character offset into the exact string sent, which is the normalized file contents. Convert it to line and column by counting `\n` in `text.slice(0, position - 1)`. The tool sends the file contents alone, with no prefix, so offsets map one to one.

If there's no `position` (for example, errors in function bodies or constraint violations), print the message, detail and hint without a location. If `internalPosition` and `internalQuery` exist, print them on a `context:` line.

### Errors that aren't SQL errors

- Raise every expected failure as an `MonarchError` with a stable `code` string, such as `CONFIG_INVALID`, `URL_MISSING`, `MIGRATION_DIR_MISSING`, `BAD_FILENAME`, `DUPLICATE_ID`, `DRIFT`, `OUT_OF_ORDER`, `HOST_NOT_ALLOWED`, `DB_EXISTS` or `NOT_CONFIRMED`.
- The CLI prints `error: <message>` with no stack trace.
- Unexpected errors print the stack only when `MONARCH_DEBUG=1` is set.

## Package structure and programmatic API

The CLI is a thin wrapper over a small ESM library. Core functions return data or throw `MonarchError`. They never print and never call `process.exit`; only `src/cli.js` does those.

### Package

- `"type": "module"`, ESM only.
- `"engines": { "node": ">=22" }`. Supported databases: Postgres 13+, required for `DROP DATABASE ... WITH (FORCE)`.
- `"bin": { "monarch": "bin/monarch.js" }` and `"exports": { ".": "./src/index.js" }`.
- Runtime dependency: `pg` only.
- Node built-ins used: `util.parseArgs` (CLI), `util.parseEnv` (`.env`), `node:crypto` (SHA-256), `node:fs/promises`, `node:path`, `node:readline/promises` (prompt), `node:test` (tests).
- Plain JavaScript with JSDoc types. No build step.

### Files

```
bin/monarch.js       #!/usr/bin/env node -> main(process.argv.slice(2))
src/cli.js        parseArgs, command dispatch, output formatting, prompts, exit codes
src/config.js     load and validate monarch.json, merge flags, resolve URL from env or .env, redaction
src/files.js      discover and validate migrations, normalize, checksum, slugify, write new files
src/db.js         connect, advisory lock, ensure table, read applied rows, quote identifiers
src/migrate.js    status() and up()
src/admin.js      createDatabase, dropDatabase, seed, reset, maintenance URL, host guard
src/errors.js     MonarchError, pg error formatting, position to line and column
src/index.js      public exports
test/             node:test unit and integration tests
```

### Public API

```js
import {
  loadConfig,
  ping,
  status,
  up,
  newMigration,
  createDatabase,
  dropDatabase,
  seed,
  reset,
  MonarchError,
} from "monarch";

const config = await loadConfig({
  cwd: process.cwd(),
  overrides: { dir: "db" },
});

const s = await status(config);
// { migrations: [{ id, name, stem, path, state: 'applied'|'pending', appliedAt? }],
//   problems:   [{ kind: 'changed'|'missing'|'out_of_order', id, stem, detail }] }

const r = await up(config, {
  to: undefined, // optional ID
  onEvent: (e) => {}, // { type: 'waiting_for_lock' | 'applied' | 'failed', stem, error? }
});
// { applied: [stem, ...] }; on failure throws an MonarchError with .applied and .failed

await reset(config, { force: false, onEvent }); // no prompt: confirming is the caller's job
```

- `loadConfig` returns a frozen, fully resolved object: absolute paths, the parsed table name, the connection string and `allowedHosts`.
- A missing connection string is detected lazily, so `newMigration` works without one.
- The host guard runs inside `createDatabase`, `dropDatabase`, `seed` and `reset`, so API callers get the same protection. `force: true` overrides it.
- Prompts exist only in the CLI layer.
- The API lets test suites run `reset(config, { force: false })` against a throwaway test database.

## Testing and acceptance criteria

Tests use `node:test` with no extra dependencies. Unit tests need nothing else. Integration tests need a real Postgres, given by `MONARCH_TEST_DATABASE_URL`, and are skipped with a notice when it isn't set.

### Test setup

- Use a `docker-compose.yml` with `postgres:17` on `localhost:5432` for local runs and CI.
- Each integration test creates a uniquely named database (`monarch_test_<random>`) and a temp project directory, and drops both in `after`.
- Run the CLI as a child process (`node bin/monarch.js ...`) for exit-code and output tests. Call the API directly for logic tests.

### Unit tests

- Slugify, including edge cases: punctuation, unicode, empty result.
- Filename parsing and validation, named and unnamed (20261125143000.sql); duplicate IDs; bad names.
- Normalization: BOM and CRLF give the same checksum as clean LF.
- No-transaction directive detection: only in the header; exact match; stops at the first SQL line.
- Config precedence (flag over file over default), unknown keys, bad types, table-name parsing.
- URL resolution: real env beats `.env`; a missing file is fine; the missing-URL message.
- Redaction never leaks the password.
- Host guard: allowlist, IPv6 brackets, `?host=`, Unix sockets.
- Mapping `position` to line and column, including line 1 and the last line.

### Integration scenarios

1. `ping` succeeds; with a bad password it fails with exit 1 and no password in the output.
2. A fresh database: `up` creates the table, applies 3 migrations in order, and prints 3 ✅ lines.
3. Running `up` again prints "Nothing to apply" and exits 0.
4. `up --to` the middle ID applies 2 of 3; `status` then shows 1 pending; `status --check` exits 1.
5. A failing second migration: the first stays applied, the second leaves no row and no partial schema changes, and the third isn't attempted. Output has an ❌ line and `file:line:col`.
6. Editing an applied file makes `status` report **changed** and `up` refuse, with nothing applied.
7. Deleting an applied file gives **missing**, with the same refusal.
8. Adding a file older than the latest applied one gives **out of order**, with the same refusal and the rename hint.
9. A no-transaction migration with `create index concurrently` succeeds. The same statement without the directive fails cleanly.
10. Two `up` processes started at once: each migration is applied exactly once, and one prints the waiting message.
11. A schema-qualified `table` creates the schema and table; a migration that runs `set search_path` doesn't break bookkeeping.
12. `db create`, then a second `db create`, exits 1. `db drop` on a missing database exits 0.
13. `db reset --yes` on an existing database with an open connection succeeds and seeds. Without `seed.sql`, it prints the skip message.
14. `db drop` with a host not on the list exits 1 without `--force`. Not in a terminal and without `--yes`, it exits 1 without dropping.
15. `new` twice in the same second gives two distinct, unique IDs.

### Acceptance criteria

- [ ] All eight commands behave as specified in Commands, with the specified exit codes.
- [ ] A project with only `db/migrations/*.sql` and `DATABASE_URL` in `.env` works with no `monarch.json`.
- [ ] Every setting in the Configuration table works from both `monarch.json` and its CLI flag (where it has one).
- [ ] Drift and out-of-order checks block `up` before any SQL runs.
- [ ] Each migration and its row commit or roll back together; no-transaction migrations work.
- [ ] Concurrent `up` runs are serialized by the advisory lock.
- [ ] `db` commands refuse hosts outside `allowedHosts` without `--force`, and need confirmation.
- [ ] SQL errors show `file:line:col` and the offending line.
- [ ] No password ever appears in any output.
- [ ] `pg` is the only runtime dependency; no build step; Node 22+.
- [ ] All unit and integration tests pass against Postgres 13 and 17.
- [ ] The README covers install, layout, config, every command, the no-transaction directive and its single-statement rule, the out-of-order fix, and the `ALTER TYPE ... ADD VALUE` gotcha.

## Implementation order and scope

Build in seven steps. Each ends with passing tests, so a coding agent can stop and hand off at any boundary.

1. **Skeleton:** `package.json`, `bin/monarch.js`, `src/cli.js` with `parseArgs`, `--help` and `--version`, the exit-code plumbing and `MonarchError`.
2. **Config and files:** `config.js` and `files.js`, plus the `new` command. Unit tests for everything in them.
3. **Connection:** URL resolution, redaction and `ping`. Add docker-compose and the integration test harness.
4. **Status:** reading the table, drift checks, ordering checks and `status [--check]`.
5. **Up:** the advisory lock, ensuring the table, transactional apply, the no-transaction directive, `--to` and `lockTimeout`.
6. **Errors:** SQL error formatting with `file:line:col` and the caret line.
7. **Dev commands and finish:** the host guard, prompts, `db create`, `db drop`, `db seed` and `db reset`. Then the public API exports and the README.

### Out of scope for v1

- Down migrations, in any form.
- Databases other than Postgres.
- Baselining an existing database.
- JS or TS migrations, repeatable migrations, multiple seed files.
- A `--url` flag.
- Colored output, a `--dry-run` mode, `statement_timeout`.

### Possible later additions

- `monarch baseline <id>` to adopt an existing database.
- A `seeds/` directory for multiple ordered seed files.
- `--dry-run` on `up` to list what would run.
- A `statementTimeout` setting alongside `lockTimeout`.
- Optional colored output that respects `NO_COLOR`.

### Open questions

- None. The name is settled as Monarch (package `@sjoedev/monarch`, binary `monarch`). Everything derived from it lives in a single constants module.
