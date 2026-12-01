import { readFile } from "node:fs/promises";
import { once } from "node:events";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { checkTarget, createDatabase, dropDatabase, reset, seed, type ResetEvent } from "./admin.ts";
import { loadConfig, scrub, type Config } from "./config.ts";
import { DEBUG_ENV, DISPLAY_NAME, NAME } from "./constants.ts";
import { ping } from "./db.ts";
import { MonarchError } from "./errors.ts";
import { init, newMigration } from "./index.ts";
import { MigrationFailedError, status, up, type UpEvent } from "./migrate.ts";

const OPTIONS = {
  dir: { type: "string" },
  table: { type: "string" },
  "env-file": { type: "string" },
  "url-env": { type: "string" },
  "lock-timeout": { type: "string" },
  config: { type: "string" },
  force: { type: "boolean" },
  yes: { type: "boolean" },
  check: { type: "boolean" },
  seed: { type: "boolean" },
  to: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

const USAGE = `${DISPLAY_NAME}: forward-only SQL migrations for Postgres.

Usage: ${NAME} <command> [options]

Commands:
  ping                      Test the connection settings
  status [--check]          Show applied, pending and problem migrations
  init [--seed] [--config]  Create the migrations folder
  new [name]                Create a migration file
  up [--to <id>]            Apply pending migrations
  db create                 Create the database (dev only)
  db drop                   Drop the database (dev only)
  db seed                   Run seed.sql (dev only)
  db reset                  Drop, create, migrate and seed (dev only)

Options:
  --dir <path>              Base folder (default: db)
  --table <name>            Migrations table, optionally schema-qualified (default: ${NAME}_migrations)
  --env-file <path>         Dotenv file to read (default: .env)
  --url-env <NAME>          Variable holding the connection string (default: DATABASE_URL)
  --lock-timeout <value>    Postgres lock_timeout for migrations, such as 5s
  --config <path>           Config file to read (default: ./${NAME}.json)
  --seed                    With init: also create an empty seed.sql
  --config                  With init: also create ${NAME}.json (takes no path there)
  --check                   With status: exit 1 when migrations are pending
  --to <id>                 With up: stop after this migration ID
  --force                   Let db commands run against hosts outside allowedHosts
  --yes                     Skip the confirmation prompt on db drop and db reset
  -h, --help                Show this help
  -v, --version             Show the version
`;

/** Flags that only make sense for one command. */
const COMMAND_FLAGS = { check: "status", to: "up", seed: "init" } as const;

const DB_COMMANDS = ["create", "drop", "seed", "reset"] as const;
type DbCommand = (typeof DB_COMMANDS)[number];

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true; strict: true }>>["values"];

/** Where the CLI reads from and writes to. Everything defaults to the process. */
export interface Io {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: { write(text: string): unknown };
  stderr?: { write(text: string): unknown };
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
}

/** @param date `YYYY-MM-DD HH:MM:SSZ` */
const formatTimestamp = (date: Date) => `${date.toISOString().slice(0, 19).replace("T", " ")}Z`;

const isUsageError = (err: unknown) => err instanceof MonarchError && err.code === "USAGE";

/**
 * Runs the CLI and returns the exit code. The only place that prints.
 */
export async function main(argv: string[], io: Io = {}): Promise<number> {
  const { cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr } = io;
  const stdin = io.stdin ?? process.stdin;

  // Set once the config is loaded, so everything printed afterwards is scrubbed.
  let connectionString: string | undefined;
  const emit = (stream: { write(text: string): unknown }, text: string) =>
    stream.write(`${scrub(text, connectionString)}\n`);
  const out = (text = "") => emit(stdout, text);
  const err = (text = "") => emit(stderr, text);

  try {
    return await run();
  } catch (error) {
    return report(error);
  }

  async function run(): Promise<number> {
    let parsed;
    try {
      // `init` uses --config as a switch; everywhere else it takes a path.
      const first = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: false });
      // The cast keeps the flag types; for init, `config` is read as a boolean below.
      const options = (
        first.positionals[0] === "init" ? { ...OPTIONS, config: { type: "boolean" } } : OPTIONS
      ) as typeof OPTIONS;
      parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    } catch (e) {
      throw new MonarchError("USAGE", e instanceof Error ? e.message : String(e));
    }
    const { values: flags, positionals } = parsed;

    if (flags.help) {
      out(USAGE.trimEnd());
      return 0;
    }
    if (flags.version) {
      const pkg: { version: string } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
      out(pkg.version);
      return 0;
    }

    const [command, ...rest] = positionals;
    if (!command) throw new MonarchError("USAGE", "Missing command.");
    for (const [flag, owner] of Object.entries(COMMAND_FLAGS)) {
      if (flags[flag as keyof typeof COMMAND_FLAGS] !== undefined && command !== owner) {
        throw new MonarchError("USAGE", `Unknown option '--${flag}' for \`${command}\`.`);
      }
    }

    const load = async (): Promise<Config> => {
      const config = await loadConfig({
        cwd,
        env,
        configPath: typeof flags.config === "string" ? flags.config : undefined,
        overrides: {
          dir: flags.dir,
          table: flags.table,
          envFile: flags["env-file"],
          urlEnv: flags["url-env"],
          lockTimeout: flags["lock-timeout"],
        },
      });
      connectionString = config.connectionString;
      return config;
    };

    switch (command) {
      case "ping":
        expectArgs(command, rest, 0);
        return cmdPing(await load());
      case "status":
        expectArgs(command, rest, 0);
        return cmdStatus(await load(), flags.check ?? false);
      case "init":
        expectArgs(command, rest, 0);
        return cmdInit(await load(), { seed: flags.seed ?? false, config: (flags.config as unknown) === true });
      case "new":
        expectArgs(command, rest, 0, 1);
        return cmdNew(await load(), rest[0]);
      case "up":
        expectArgs(command, rest, 0);
        return cmdUp(await load(), flags.to);
      case "db": {
        const [sub, ...extra] = rest;
        if (!isDbCommand(sub)) {
          throw new MonarchError(
            "USAGE",
            sub ? `Unknown db command '${sub}'.` : `Missing db command (${DB_COMMANDS.join(", ")}).`,
          );
        }
        expectArgs(`db ${sub}`, extra, 0);
        return cmdDb(await load(), sub, flags);
      }
      default:
        throw new MonarchError("USAGE", `Unknown command '${command}'.`);
    }
  }

  function isDbCommand(value: string | undefined): value is DbCommand {
    return DB_COMMANDS.some((c) => c === value);
  }

  function expectArgs(command: string, args: string[], min: number, max = min): void {
    if (args.length < min) throw new MonarchError("USAGE", `Missing argument for \`${command}\`.`);
    if (args.length > max) throw new MonarchError("USAGE", `Unexpected argument '${args[max]}' for \`${command}\`.`);
  }

  /** Prints a failure and returns the exit code. */
  function report(error: unknown): number {
    if (isUsageError(error)) {
      err(`error: ${(error as MonarchError).message}`);
      err();
      err(USAGE.trimEnd());
      return 2;
    }
    if (error instanceof MigrationFailedError) {
      err();
      err(`error: ${error.message}`);
      err();
      const failed = `${error.applied.length} applied, 1 failed.`;
      err(error.remaining > 0 ? `${failed} Later migrations were not attempted.` : failed);
    } else if (error instanceof MonarchError) {
      err(error.code === "ABORTED" ? error.message : `error: ${error.message}`);
    } else {
      err(`error: ${error instanceof Error ? error.message : String(error)}`);
      if (env[DEBUG_ENV] === "1" && error instanceof Error && error.stack) err(error.stack);
    }
    return 1;
  }

  /**
   * Asks before a destructive command. Without a terminal, `--yes` is required.
   * @param question what will happen, such as `This will DROP app on localhost:5432.`
   */
  async function confirm(question: string, { database, verb }: { database: string; verb: string }, yes?: boolean) {
    if (yes) return;
    if (!stdin.isTTY) {
      throw new MonarchError(
        "NOT_CONFIRMED",
        `Refusing to ${verb} ${database} without confirmation: not running in a terminal. Pass --yes to continue.`,
      );
    }
    stdout.write(`${question} Continue? [y/N] `);
    const rl = readline.createInterface({ input: stdin });
    try {
      // Input that ends without an answer (Ctrl-D) counts as no.
      const asked = rl.question("");
      asked.catch(() => {});
      const answer = await Promise.race([asked, once(rl, "close").then(() => "")]);
      if (["y", "yes"].includes(answer.trim().toLowerCase())) return;
    } finally {
      rl.close();
    }
    throw new MonarchError("ABORTED", "Aborted.");
  }

  async function cmdPing(config: Config): Promise<number> {
    const result = await ping(config);
    out(`Connected to ${result.target} (PostgreSQL ${result.version}) ✅`);
    return 0;
  }

  async function cmdStatus(config: Config, check: boolean): Promise<number> {
    const { migrations, problems } = await status(config);
    const width = Math.max(0, ...migrations.map((m) => m.stem.length)) + 3;
    for (const m of migrations) {
      out(
        m.appliedAt
          ? `${m.stem.padEnd(width)}applied  ${formatTimestamp(m.appliedAt)}`
          : `${m.stem.padEnd(width)}pending`,
      );
    }
    const applied = migrations.filter((m) => m.state === "applied").length;
    const pending = migrations.length - applied;
    if (migrations.length > 0) out();
    out(`${applied} applied, ${pending} pending`);

    if (problems.length > 0) {
      const label = { changed: "changed", missing: "missing", out_of_order: "out of order" };
      out();
      out("Problems:");
      for (const p of problems) out(`  ${label[p.kind].padEnd(14)}${p.stem} (${p.detail})`);
    }
    return problems.length > 0 || (check && pending > 0) ? 1 : 0;
  }

  async function cmdInit(config: Config, options: { seed: boolean; config: boolean }): Promise<number> {
    for (const r of await init(config, options)) {
      out(r.created ? `Created ${r.path}` : `${r.path} already exists, skipping.`);
    }
    return 0;
  }

  async function cmdNew(config: Config, name: string | undefined): Promise<number> {
    const created = await newMigration(config, { name });
    out(`Created ${created.relativePath}`);
    return 0;
  }

  /** Prints progress lines as `up` and `db reset` work. */
  function progress(event: UpEvent | ResetEvent): void {
    switch (event.type) {
      case "waiting_for_lock":
        out(`Waiting for another ${DISPLAY_NAME} process to finish...`);
        break;
      case "applied":
        out(`${event.stem} applied ✅`);
        break;
      case "failed":
        out(`${event.stem} ERROR ❌`);
        break;
      case "dropped":
        out(`Dropped ${event.database}`);
        break;
      case "created":
        out(`Created ${event.database}`);
        break;
      case "seeded":
        out(`Seeded from ${event.file} ✅`);
        break;
      case "seed_skipped":
        out("No seed file, skipping.");
        break;
    }
  }

  async function cmdUp(config: Config, to: string | undefined): Promise<number> {
    const result = await up(config, { to, onEvent: progress });
    if (result.alreadyApplied) {
      out(`${result.alreadyApplied} is already applied. Nothing to do.`);
    } else if (result.applied.length === 0) {
      out("Nothing to apply. Database is up to date.");
    } else {
      out(`${result.applied.length} applied.`);
    }
    return 0;
  }

  async function cmdDb(config: Config, sub: DbCommand, flags: Flags): Promise<number> {
    const force = flags.force ?? false;
    switch (sub) {
      case "create": {
        const { database } = await createDatabase(config, { force });
        out(`Created ${database}`);
        return 0;
      }
      case "drop": {
        const target = checkTarget(config, { command: "db drop", force, destructive: true });
        await confirm(
          `This will DROP ${target.database} on ${target.host}:${target.port}.`,
          { database: target.database, verb: "drop" },
          flags.yes,
        );
        const { database, dropped } = await dropDatabase(config, { force });
        out(dropped ? `Dropped ${database}` : `Database ${database} does not exist.`);
        return 0;
      }
      case "seed": {
        const { file } = await seed(config, { force });
        out(`Seeded from ${file} ✅`);
        return 0;
      }
      case "reset": {
        const target = checkTarget(config, { command: "db reset", force, destructive: true });
        await confirm(
          `This will DROP and recreate ${target.database} on ${target.host}:${target.port}.`,
          { database: target.database, verb: "reset" },
          flags.yes,
        );
        await reset(config, { force, onEvent: progress });
        return 0;
      }
    }
  }
}
