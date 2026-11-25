# Monarch

A forward-only SQL migration CLI for Node.js projects on Postgres.

- **Forward only.** No down migrations. Fix problems with a new migration.
- **Disposable dev databases.** Drop and rebuild from migrations plus `seed.sql` with one command.
- **Immutable history.** Each applied migration's checksum is stored. `up` refuses to run if an applied file was edited or deleted.
- **Linear history.** A pending migration older than the newest applied one is an error.
- **Zero config.** `db/migrations/` and `DATABASE_URL` in `.env` is enough.
- **One dependency.** `pg`. Node 22+. Postgres 13+.

## Install

```sh
pnpm add --save-dev @sjoedev/monarch   # or: npm install --save-dev @sjoedev/monarch
pnpm monarch --help                    # or: npx monarch --help
```

Add scripts if you like:

```json
{ "scripts": { "migrate": "monarch up", "db:reset": "monarch db reset" } }
```

## Quick start

```sh
echo 'DATABASE_URL=postgres://app:secret@localhost:5432/app_dev' > .env
npx monarch new "create users"        # creates db/migrations/<timestamp>-create-users.sql
# edit the file, then:
npx monarch db create                 # dev only: create the database
npx monarch up
npx monarch status
```

## Project layout

```
my-app/
  db/
    migrations/
      20261101120000-create-users.sql
      20261110093015-add-orders.sql
      20261118170422.sql        (unnamed: the name is optional)
    seed.sql                    (optional, dev data only)
  monarch.json                     (optional)
  .env                          (optional)
  package.json
```

### Migration files

Plain `.sql` files named `<id>-<name>.sql`.

- `id` is a 14-digit UTC timestamp, `YYYYMMDDHHMMSS`. Because it has a fixed width, string order is chronological order.
- `name` is optional: lowercase ASCII letters and digits separated by single hyphens. Both `20261101120000-create-users.sql` and `20261118170422.sql` are valid.
- Only the top level of `<dir>/migrations/` is read. Subdirectories and files that don't end in `.sql` (a `.gitkeep`, a README) are ignored.
- A `.sql` file whose name doesn't match the pattern is an **error**, as are two files with the same ID. All file errors are reported before connecting to the database.

Files are read as UTF-8, a leading BOM is removed, and `\r\n` and lone `\r` become `\n` before they are hashed or run. The checksum is the SHA-256 of that text, so a Windows checkout doesn't look like an edit.

### Writing migrations

Each file runs in its own transaction, sent as one multi-statement query. The tool never splits or parses your SQL.

> **Don't put `BEGIN`, `COMMIT` or `ROLLBACK` in a migration.** The tool already wraps the file in a transaction. (It does not try to detect them, since PL/pgSQL bodies contain `BEGIN`.)

#### Statements that can't run in a transaction

`CREATE INDEX CONCURRENTLY`, `REINDEX ... CONCURRENTLY` and `VACUUM` can't run inside a transaction. Opt out with a line reading exactly `-- monarch:no-transaction` in the file's leading comment block:

```sql
-- monarch:no-transaction
create index concurrently if not exists orders_user_id_idx on orders (user_id);
```

- The directive is only recognised in the header: the lines from the top of the file that are blank or start with `--`. It stops being looked for at the first SQL line, and must match exactly.
- **An opted-out file must contain a single statement.** Postgres runs a multi-statement query as one implicit transaction, so `CONCURRENTLY` fails if anything else is in the file. The tool doesn't check this; it's in the `monarch new` template.
- The statement runs with no `BEGIN`, and the migration is recorded right after it succeeds. If the statement succeeds but recording fails (say the connection drops), the change is applied but not recorded. Write these migrations so they can safely run twice (`IF NOT EXISTS`).
- A failed `CREATE INDEX CONCURRENTLY` can leave an `INVALID` index behind. Fix it with a forward migration or a manual `DROP INDEX`.

#### `ALTER TYPE ... ADD VALUE`

`ALTER TYPE ... ADD VALUE` works inside a transaction, but the new value **can't be used until that transaction commits**. Put anything that uses the new value (a default, an insert, an index predicate) in a **later migration**.

## Configuration

Every setting is optional. Flags override `monarch.json`, which overrides the defaults.

| Key (`monarch.json`) | Flag                     | Default                             | Meaning                                                                                 |
| -------------------- | ------------------------ | ----------------------------------- | --------------------------------------------------------------------------------------- |
| `dir`                | `--dir <path>`           | `"db"`                              | Base folder. Migrations live in `<dir>/migrations/`, the seed file at `<dir>/seed.sql`. |
| `table`              | `--table <name>`         | `"monarch_migrations"`              | Migrations table. May include a schema: `"ops.monarch_migrations"`.                     |
| `envFile`            | `--env-file <path>`      | `".env"`                            | Dotenv file to read. A missing file is not an error.                                    |
| `urlEnv`             | `--url-env <NAME>`       | `"DATABASE_URL"`                    | Name of the variable holding the connection string.                                     |
| `allowedHosts`       | none                     | `["localhost", "127.0.0.1", "::1"]` | Hosts the `db` commands may touch. Config only, on purpose.                             |
| `lockTimeout`        | `--lock-timeout <value>` | unset                               | Postgres `lock_timeout` for migrations, such as `"5s"`. Unset waits indefinitely.       |

Other flags: `--config <path>` (use a config file other than `./monarch.json`; a missing explicit file is an error), `--force`, `--yes`, `--help`, `--version`.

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

- The project root is the current working directory. Relative paths in `monarch.json` resolve against the directory holding it; relative paths in flags resolve against the working directory.
- Invalid JSON, unknown keys and wrong types are errors. `table` must be `name` or `schema.name`, each part matching `^[A-Za-z_][A-Za-z0-9_]*$`.

### The connection string

There is deliberately no `--url` flag, and the URL is never stored in `monarch.json`. It is read from the environment variable named by `urlEnv` first, then from `envFile`. Real environment variables always win, so platforms that inject `DATABASE_URL` need no `.env`. Nothing is written into `process.env`. The string is passed to `pg` unchanged, so `sslmode` and friends work.

Wherever the connection is shown, only `user@host:port/database` is printed. The password never appears in output or error messages.

## Commands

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

An unknown command or flag, or a missing argument, prints usage to stderr and exits 2.

### `monarch ping`

```
$ monarch ping
Connected to app@localhost:5432/app_dev (PostgreSQL 17.2) ✅
```

### `monarch status [--check]`

Read-only, takes no lock. If the migrations table doesn't exist, everything is pending.

```
$ monarch status
20261101120000-create-users   applied  2026-11-01 12:03:11Z
20261110093015-add-orders     applied  2026-11-10 09:31:47Z
20261125143000-add-index      pending

2 applied, 1 pending
```

Problems are listed after the table and make the command exit 1:

- **changed**: an applied migration's file no longer matches its stored checksum.
- **missing**: a row exists in the table with no matching file.
- **out of order**: a pending migration is older than the newest applied one.

With `--check`, pending migrations also exit 1, which makes a good CI gate.

### `monarch new [name]`

Creates `<dir>/migrations/<id>[-<slug>].sql` from a template, creating the directory if needed. The name is slugged: lowercased, every run of other characters becomes one `-`, and leading and trailing `-` are trimmed. `monarch new "Add Users Table!"` gives `20261125143000-add-users-table.sql`. With no name (or `""`), the file is unnamed. A non-empty name with nothing usable, such as `monarch new "!!!"`, is a usage error. If the ID is taken, a second is added until it's unique. Existing files are never overwritten. `new` never connects to the database.

### `monarch up [--to <id>]`

Applies pending migrations in ID order, one transaction each, then records each in the migrations table.

```
$ monarch up
20261101120000-create-users applied ✅
20261110093015-add-orders applied ✅
20261125143000-add-index ERROR ❌

error: column "user_id" does not exist [42703]
  at db/migrations/20261125143000-add-index.sql:3:28

  3 | create index on orders (user_id);
    |                          ^

2 applied, 1 failed. Later migrations were not attempted.
```

- Before running anything it checks the whole history: edited files, deleted files and out-of-order files are all reported together, and nothing is applied.
- Migrations applied before a failure stay applied. A failed migration leaves no row and no partial changes.
- `--to <id>` stops after that migration. It takes the 14-digit ID only. An ID with no file is a usage error (exit 2); one that's already applied prints a note and exits 0.
- **Concurrency:** `up` holds a Postgres advisory lock (keyed on the migrations table), so several processes can run it at once and each migration is applied once. A waiting process prints `Waiting for another Monarch process to finish...`.
- `lockTimeout`, when set, applies to migration statements and not to the wait for another `up`.
- The migrations table (and its schema, if `table` is qualified) is created on first use. Only `up` and `db reset` create it.

#### Fixing an out-of-order migration

This usually happens when a branch merges late: your migration has an older timestamp than one already applied.

```
Out-of-order migration: 20261105080000-add-tags is older than the latest
applied migration (20261110093015). Rename it with a newer timestamp,
for example by moving its contents into a file from `monarch new add-tags`.
In dev, then run `monarch db reset`.
```

Run `monarch new add-tags`, move the SQL into the new file, and delete the old one. In dev, `monarch db reset` rebuilds the database; production keeps one linear history. There is no override flag.

### Dev commands: `monarch db ...`

These are for local databases only. They refuse to run unless the target host is in `allowedHosts` (or `--force` is given), and `drop` and `reset` ask for confirmation.

- **`db create`**: connects to the maintenance database (`postgres`, falling back to `template1`) and creates the database named in the URL. Exits 1 if it already exists.
- **`db drop`**: `drop database if exists ... with (force)` (Postgres 13+), which ends other sessions on the database. Exits 0 if it doesn't exist.
- **`db seed`**: runs `<dir>/seed.sql` in one transaction. A missing seed file is an error. It doesn't check migration status.
- **`db reset`**: drop if it exists, create, `up`, then seed (or `No seed file, skipping.`). Migration files are validated before anything is dropped. On a database that doesn't exist yet, it's a build.

```
$ monarch db reset
This will DROP and recreate app_dev on localhost:5432. Continue? [y/N] y
Dropped app_dev
Created app_dev
20261101120000-create-users applied ✅
20261110093015-add-orders applied ✅
Seeded from db/seed.sql ✅
```

#### Safety

- **Host allowlist.** The host is `new URL(url).hostname` (lowercased, IPv6 brackets removed), or the `?host=` query parameter if present. An empty host or one starting with `/` is a Unix socket and always allowed. Matching is exact: no wildcards, no DNS. Docker Compose users add their service name (`"db"`) to `allowedHosts`. It can only be set in `monarch.json`, so a production host never lands on the list by accident.
- **Confirmation.** In a terminal, `drop` and `reset` ask `[y/N]`; only `y` or `yes` continues. Outside a terminal (CI, scripts) they fail unless `--yes` is passed. `--force` does **not** imply `--yes`.
- **Hard stops.** `db drop` and `db reset` always refuse `postgres`, `template0` and `template1`, even with `--force`.

## Exit codes

| Code | Meaning                                                                                                                                             |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Success, including "nothing to apply"                                                                                                               |
| 1    | Failure: config, connection, migration or seed SQL, drift, out of order, guard refusal, aborted prompt, or `status --check` with pending migrations |
| 2    | Usage error: unknown command or flag, missing argument, bad `--to` ID, a non-empty name that slugs to nothing                                       |

Normal output goes to stdout and errors to stderr. SQL errors show the message, SQLSTATE in brackets, `file:line:col`, the offending line with a caret, and any `detail:` and `hint:`. Set `MONARCH_DEBUG=1` to see stack traces for unexpected errors.

## The migrations table

```sql
create table if not exists monarch_migrations (
  id          text primary key,         -- '20261101120000'
  name        text not null,            -- 'create-users', or '' when unnamed
  checksum    text not null,            -- sha256 hex of normalized file
  applied_at  timestamptz not null default now()
);
```

Rows are only ever inserted, never updated or deleted. The tool always uses the fully quoted, schema-qualified name, so a migration that changes `search_path` can't break its bookkeeping. Renaming an applied file's slug (same ID, same contents) is not a problem.

## Programmatic API

```js
import { loadConfig, status, up, newMigration, reset, MonarchError } from "@sjoedev/monarch";

const config = await loadConfig({ cwd: process.cwd(), overrides: { dir: "db" } });

const s = await status(config);
// { migrations: [{ id, name, stem, path, state: 'applied'|'pending', appliedAt? }],
//   problems:   [{ kind: 'changed'|'missing'|'out_of_order', id, stem, detail }] }

const r = await up(config, {
  to: undefined, // optional ID
  onEvent: (e) => {}, // { type: 'waiting_for_lock' | 'applied' | 'failed', stem, error? }
});
// { applied: [stem, ...] }
// On failure throws an MonarchError with .applied and .failed.

await reset(config, { force: false, onEvent }); // no prompt: confirming is the caller's job
```

Also exported: `ping`, `newMigration`, `createDatabase`, `dropDatabase`, `seed`. Core functions return data or throw `MonarchError` (with a stable `.code` such as `DRIFT`, `OUT_OF_ORDER`, `MIGRATION_FAILED`, `HOST_NOT_ALLOWED`); they never print and never exit.

The package is written in TypeScript and ships its own type declarations. Two subclasses of `MonarchError` carry extra detail: `MigrationFailedError` (`.applied`, `.failed`, `.remaining`) and `HistoryError` (`.problems`, for `DRIFT` and `OUT_OF_ORDER`). The `Config`, `Status`, `Problem`, `UpEvent` and `ResetEvent` types are exported too.

`loadConfig` returns a frozen, fully resolved object. A missing connection string is only an error when something needs it, so `newMigration` works without one. The host guard runs inside `createDatabase`, `dropDatabase`, `seed` and `reset`, so API callers get the same protection; `force: true` overrides it. That makes `reset(config, { force: false })` a convenient way to rebuild a throwaway test database in a test suite.

## Development

The source is TypeScript in `src/`, compiled to `dist/` with `tsc` (`pnpm build`). Tests are TypeScript too and run directly with Node's built-in type stripping, so developing needs Node 22.18 or newer; the published package only needs Node 22.

```sh
pnpm install
pnpm typecheck               # tsc over src and test
pnpm fmt                     # prettier --write src
pnpm test                    # builds, then runs all tests; integration tests are skipped without a database
docker compose up -d --wait  # postgres 17 on :5432 and postgres 13 on :5433
MONARCH_TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test
```

The CLI tests run the built `dist/bin.js` as a child process, which is why `pnpm test` builds first.

Integration tests create a uniquely named database (`monarch_test_<random>`) and a temp project per test and drop both afterwards.

Everything that depends on the tool's name (the directive prefix, lock key prefix, default table, config file name and `MONARCH_*` environment variables) lives in [src/constants.ts](src/constants.ts).

## Not in v1

Down migrations, other databases, baselining an existing database, JS/TS or repeatable migrations, multiple seed files, a `--url` flag, colored output, `--dry-run` and `statement_timeout`.
