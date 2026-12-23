# Monarch

Monarch is a forward-only SQL migration tool for Postgres. Migrations are plain `.sql` files with a timestamp in
their name. Monarch applies them in order, records each one in a table and refuses to run when the history no longer
matches the files. There are no down migrations: to undo a change, write a new migration.

It is a single binary written in Go. Install it from npm (for Node.js projects) or download it from the GitHub
releases.

## Install

There are two ways to install Monarch.

### npm

Add it as a dev dependency:

```sh
npm install --save-dev @sjoedev/monarch
```

This installs a `monarch` command (run it with `npx monarch`, or from a `package.json` script). The npm package only
contains a small launcher. The binary comes in a platform package (`@sjoedev/monarch-linux-x64`, for example), which
npm installs as an optional dependency. Supported platforms are Linux, macOS and Windows on x64 and arm64.

If `monarch` says the platform package is missing, the optional dependencies were probably skipped
(`--omit=optional` or `--no-optional`). Reinstall without that flag.

### Download a binary

Every release on GitHub has one archive per platform. Each file is available at
`https://github.com/sjoedev/monarch/releases/latest/download/<file>`.

| OS      | Arch  | File                           |
| ------- | ----- | ------------------------------ |
| Linux   | x64   | `monarch-linux-amd64.tar.gz`   |
| Linux   | arm64 | `monarch-linux-arm64.tar.gz`   |
| macOS   | x64   | `monarch-darwin-amd64.tar.gz`  |
| macOS   | arm64 | `monarch-darwin-arm64.tar.gz`  |
| Windows | x64   | `monarch-windows-amd64.zip`    |
| Windows | arm64 | `monarch-windows-arm64.zip`    |

On macOS and Linux, download and unpack it in one step. Swap in the file name for your platform:

```sh
curl -L https://github.com/sjoedev/monarch/releases/latest/download/monarch-linux-amd64.tar.gz | tar xz monarch
```

On Windows, use PowerShell:

```powershell
Invoke-WebRequest -Uri https://github.com/sjoedev/monarch/releases/latest/download/monarch-windows-amd64.zip -OutFile monarch.zip
Expand-Archive monarch.zip -DestinationPath .
```

Each archive also holds `README.md` and `LICENSE`. Run `monarch --version` to check it. It prints the release version.

#### Verify the download

`checksums.txt` lists the SHA-256 checksum of every archive. To check one, save the archive to a file (the one-step
command above does not) and download `checksums.txt` next to it:

```sh
curl -LO https://github.com/sjoedev/monarch/releases/latest/download/monarch-linux-amd64.tar.gz
curl -LO https://github.com/sjoedev/monarch/releases/latest/download/checksums.txt
```

Then run one of these in the same folder. Each prints `OK` for the archive.

```sh
sha256sum --check --ignore-missing checksums.txt          # Linux
shasum -a 256 --check --ignore-missing checksums.txt      # macOS
```

On Windows, print the hash and compare it with the matching line in `checksums.txt`:

```powershell
Get-FileHash monarch-windows-amd64.zip -Algorithm SHA256
```

#### Put it on your PATH

On macOS and Linux, move the binary to a folder on your `PATH`:

```sh
sudo mv monarch /usr/local/bin/
# or, without sudo (make sure ~/.local/bin is on your PATH):
mkdir -p ~/.local/bin && mv monarch ~/.local/bin/
```

On Windows, move `monarch.exe` to a folder that is on your `PATH`, or add its folder to `PATH` in the environment
variables settings.

#### The binaries are not signed

macOS quarantines files downloaded with a browser and may refuse to run them. Remove the flag with
`xattr -d com.apple.quarantine monarch`. Files downloaded with `curl` are not quarantined.

On Windows, a file downloaded with a browser may be blocked. Run `Unblock-File .\monarch.exe`, or confirm the
SmartScreen prompt.

## Quick start

```sh
npx monarch init                    # creates db/migrations/
npx monarch new create-users        # creates db/migrations/20261125143000-create-users.sql
# write your SQL in that file
echo 'DATABASE_URL=postgres://app:secret@localhost:5432/app_dev' >> .env
npx monarch ping                    # checks the connection
npx monarch up                      # applies pending migrations
npx monarch status                  # shows what is applied and pending
```

## Commands

| Command                         | What it does                                                                    |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `init [--seed] [--with-config]` | Creates `db/migrations/`, and optionally an empty `db/seed.sql` and `monarch.json`. Never overwrites. |
| `new [name]`                    | Creates `db/migrations/<UTC timestamp>-<name>.sql`. The name is optional.       |
| `ping`                          | Connects and prints the server version.                                        |
| `status [--check]`              | Lists applied and pending migrations and any problems.                          |
| `up [--to <id>]`                | Applies pending migrations, or only those up to and including `<id>`.           |
| `db create`                     | Creates the database named in the connection string.                            |
| `db drop`                       | Drops it.                                                                       |
| `db seed`                       | Runs `db/seed.sql` in one transaction.                                          |
| `db reset`                      | Drops, creates, applies every migration and seeds.                              |

`monarch --help` prints the full usage, `monarch --version` the version.

Exit codes: `0` success, `1` failure (including `status` finding problems, or `status --check` finding pending
migrations), `2` usage error. Ctrl-C exits with `130`.

### Migration files

File names are `<14-digit UTC timestamp>.sql` or `<timestamp>-<name>.sql`, where the name is lower-case letters,
digits and single hyphens. `monarch new` creates them for you. Other `.sql` files in the folder are an error; files
with other extensions and subfolders are ignored.

Applied migrations are immutable. Monarch stores a checksum of each file (line endings and a byte-order mark do not
count) and stops if:

- an applied file was **changed** or is **missing**, or
- a pending file is **out of order**: older than the newest applied migration, as happens when branches are merged.
  Give it a newer timestamp, for example by moving its contents into a file from `monarch new`.

`status` lists every problem and `up` refuses to run until they are fixed.

Each file is sent to Postgres whole, in a single round trip, and Monarch never splits it into statements. So
anything Postgres accepts works, including functions, `do` blocks and `begin atomic` bodies. When a statement fails,
the error shows the file, line, column and the offending line.

### Transactions and the no-transaction line

Each migration runs in its own transaction, together with its row in the migrations table. If any statement fails,
nothing from that file is kept and later files are not attempted.

Some statements cannot run in a transaction, such as `create index concurrently`. To run a file outside a
transaction, put this line in its header, before any SQL:

```sql
-- monarch:no-transaction
create index concurrently orders_user_id_idx on orders (user_id);
```

The line must read exactly `-- monarch:no-transaction` (surrounding spaces are fine). Postgres still runs a file with
several statements as one implicit transaction, so put each such statement in its own file. A no-transaction file
that fails halfway is not rolled back, and it is not recorded as applied.

### Concurrency

`up` takes a Postgres advisory lock, so two `up` runs at the same time (for example two app instances starting) apply
each migration once. The second one prints `Waiting for another Monarch process to finish...` and waits.

## Configuration

Settings come from, in order of precedence: command-line flags, `monarch.json`, then defaults.

### monarch.json

Optional, in the current folder (or wherever `--config <path>` points). Paths in it are relative to the file.
Unknown keys are an error.

```json
{
  "dir": "db",
  "table": "monarch_migrations",
  "envFile": ".env",
  "urlEnv": "DATABASE_URL",
  "lockTimeout": "5s",
  "allowedHosts": ["localhost", "127.0.0.1", "::1"]
}
```

| Key            | Flag              | Default                             | Meaning                                                                                       |
| -------------- | ----------------- | ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `dir`          | `--dir`           | `db`                                | Base folder. Migrations live in `<dir>/migrations`, the seed in `<dir>/seed.sql`.               |
| `table`        | `--table`         | `monarch_migrations`                | Migrations table, optionally schema-qualified (`ops.migrations`). The schema is created if needed. |
| `envFile`      | `--env-file`      | `.env`                              | Dotenv file to read the connection string from.                                               |
| `urlEnv`       | `--url-env`       | `DATABASE_URL`                      | Name of the variable holding the connection string.                                           |
| `lockTimeout`  | `--lock-timeout`  | none                                | Postgres `lock_timeout` for migration statements, such as `5s`. It does not limit the wait for another Monarch process. |
| `allowedHosts` | none              | `["localhost", "127.0.0.1", "::1"]` | Hosts the `db` commands may touch.                                                             |

The connection string is deliberately not a config key, so it never ends up in version control.

### Connection string

Monarch reads the connection string from the variable named by `urlEnv` (`DATABASE_URL` by default):

1. from the environment, if it is set and not empty;
2. otherwise from the dotenv file (`.env` by default). A missing file is fine.

The dotenv file is only read for that one variable. Nothing is added to the environment.

Both URL and key/value forms work:

```
postgres://user:password@localhost:5432/app_dev?sslmode=disable
postgresql://user@db.internal/app
host=localhost port=5432 user=app password=secret dbname=app_dev
host=/var/run/postgresql dbname=app_dev
```

The standard libpq variables (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `PGSSLMODE`, and so on) and
`~/.pgpass` fill in anything the string leaves out. Messages show the target as `user@host:port/database` and never
print the password or the connection string.

## Safety rules for `db` commands

`db create`, `db drop`, `db seed` and `db reset` are meant for local development databases:

- **Allowed hosts only.** They refuse any host that is not in `allowedHosts` (by default `localhost`, `127.0.0.1` and
  `::1`). Unix sockets are always allowed. Add a host to `allowedHosts`, or pass `--force` to override for one run.
- **System databases are protected.** `db drop` and `db reset` never touch `postgres`, `template0` or `template1`,
  not even with `--force`.
- **Confirmation.** `db drop` and `db reset` ask `Continue? [y/N]` and only go ahead on `y` or `yes`. When not running
  in a terminal (CI, scripts) they refuse unless you pass `--yes`. `--force` does not imply `--yes`.
- **Checks come first.** The host and system database checks run before the prompt. `db reset` also validates the
  migration files before it drops anything.

`db drop` and `db reset` connect to the `postgres` maintenance database to drop and create, and they end other
sessions connected to the target database (ending sessions requires Postgres 13 or later).

## License

MIT. See [LICENSE](LICENSE).
