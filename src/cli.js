import { readFile } from "node:fs/promises";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { checkTarget, createDatabase, dropDatabase, reset, seed } from "./admin.js";
import { loadConfig, scrub } from "./config.js";
import { DEBUG_ENV, NAME } from "./constants.js";
import { ping } from "./db.js";
import { AcmeError } from "./errors.js";
import { status, up } from "./migrate.js";
import { newMigration } from "./index.js";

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
  to: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

const USAGE = `Usage: ${NAME} <command> [options]

Commands:
  ping                   Test the connection settings
  status [--check]       Show applied, pending and problem migrations
  new [name]             Create a migration file
  up [--to <id>]         Apply pending migrations
  db create              Create the database (dev only)
  db drop                Drop the database (dev only)
  db seed                Run seed.sql (dev only)
  db reset               Drop, create, migrate and seed (dev only)

Options:
  --dir <path>           Base folder (default: db)
  --table <name>         Migrations table, optionally schema-qualified (default: ${NAME}_migrations)
  --env-file <path>      Dotenv file to read (default: .env)
  --url-env <NAME>       Variable holding the connection string (default: DATABASE_URL)
  --lock-timeout <value> Postgres lock_timeout for migrations, such as 5s
  --config <path>        Config file to read (default: ./${NAME}.json)
  --check                With status: exit 1 when migrations are pending
  --to <id>              With up: stop after this migration ID
  --force                Let db commands run against hosts outside allowedHosts
  --yes                  Skip the confirmation prompt on db drop and db reset
  -h, --help             Show this help
  -v, --version          Show the version
`;

/** Flags that only make sense for one command. */
const COMMAND_FLAGS = { check: "status", to: "up" };

/** Error codes that mean the tool was called wrongly (exit code 2). */
const isUsageError = (err) => err instanceof AcmeError && err.code === "USAGE";

/** @param {Date} date */
const formatTimestamp = (date) => `${date.toISOString().slice(0, 19).replace("T", " ")}Z`;

/**
 * Runs the CLI and returns the exit code. The only place that prints.
 * @param {string[]} argv
 * @param {object} [io]
 * @param {string} [io.cwd]
 * @param {NodeJS.ProcessEnv} [io.env]
 * @param {{ write(s: string): unknown }} [io.stdout]
 * @param {{ write(s: string): unknown }} [io.stderr]
 * @param {NodeJS.ReadableStream & { isTTY?: boolean }} [io.stdin]
 * @returns {Promise<number>}
 */
export async function main(argv, io = {}) {
  const { cwd = process.cwd(), env = process.env, stdout = process.stdout, stderr = process.stderr } = io;
  const stdin = io.stdin ?? process.stdin;

  let connectionString;
  const emit = (stream, text) => stream.write(`${scrub(text, connectionString)}\n`);
  const out = (text = "") => emit(stdout, text);
  const err = (text = "") => emit(stderr, text);

  try {
    return await run();
  } catch (error) {
    return report(error);
  }

  async function run() {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    } catch (e) {
      throw new AcmeError("USAGE", e.message);
    }
    const { values: flags, positionals } = parsed;

    if (flags.help) {
      out(USAGE.trimEnd());
      return 0;
    }
    if (flags.version) {
      const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
      out(pkg.version);
      return 0;
    }

    const [command, ...rest] = positionals;
    if (!command) throw new AcmeError("USAGE", "Missing command.");
    for (const [flag, owner] of Object.entries(COMMAND_FLAGS)) {
      if (flags[flag] !== undefined && command !== owner) {
        throw new AcmeError("USAGE", `Unknown option '--${flag}' for \`${command}\`.`);
      }
    }

    const load = async () => {
      const config = await loadConfig({
        cwd,
        env,
        configPath: flags.config,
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
        return cmdStatus(await load(), flags.check);
      case "new":
        expectArgs(command, rest, 0, 1);
        return cmdNew(await load(), rest[0]);
      case "up":
        expectArgs(command, rest, 0);
        return cmdUp(await load(), flags.to);
      case "db": {
        const [sub, ...extra] = rest;
        if (!["create", "drop", "seed", "reset"].includes(sub)) {
          throw new AcmeError(
            "USAGE",
            sub ? `Unknown db command '${sub}'.` : "Missing db command (create, drop, seed or reset).",
          );
        }
        expectArgs(`db ${sub}`, extra, 0);
        return cmdDb(await load(), sub, flags);
      }
      default:
        throw new AcmeError("USAGE", `Unknown command '${command}'.`);
    }
  }

  function expectArgs(command, args, min, max = min) {
    if (args.length < min) throw new AcmeError("USAGE", `Missing argument for \`${command}\`.`);
    if (args.length > max) throw new AcmeError("USAGE", `Unexpected argument '${args[max]}' for \`${command}\`.`);
  }

  /** Prints a failure and returns the exit code. */
  function report(error) {
    if (isUsageError(error)) {
      err(`error: ${error.message}`);
      err();
      err(USAGE.trimEnd());
      return 2;
    }
    if (error instanceof AcmeError) {
      if (error.code === "MIGRATION_FAILED") {
        err();
        err(`error: ${error.message}`);
        err();
        const failed = `${error.applied.length} applied, 1 failed.`;
        err(error.remaining > 0 ? `${failed} Later migrations were not attempted.` : failed);
      } else if (error.code === "NOT_CONFIRMED" && error.aborted) {
        err("Aborted.");
      } else {
        err(`error: ${error.message}`);
      }
      return 1;
    }
    err(`error: ${error?.message ?? error}`);
    if (env[DEBUG_ENV] === "1" && error?.stack) err(error.stack);
    return 1;
  }

  /**
   * Asks before a destructive command. Without a terminal, `--yes` is required.
   * @param {string} question
   * @param {{ database: string, verb: string }} what
   */
  async function confirm(question, { database, verb }, { yes }) {
    if (yes) return;
    if (!stdin.isTTY) {
      throw new AcmeError(
        "NOT_CONFIRMED",
        `Refusing to ${verb} ${database} without confirmation: not running in a terminal. Pass --yes to continue.`,
      );
    }
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      const answer = (await rl.question(`${question} Continue? [y/N] `)).trim().toLowerCase();
      if (answer === "y" || answer === "yes") return;
    } finally {
      rl.close();
    }
    throw new AcmeError("NOT_CONFIRMED", "Aborted.", { aborted: true });
  }

  async function cmdPing(config) {
    const result = await ping(config);
    out(`Connected to ${result.target} (PostgreSQL ${result.version}) ✅`);
    return 0;
  }

  async function cmdStatus(config, check) {
    const { migrations, problems } = await status(config);
    const width = Math.max(0, ...migrations.map((m) => m.stem.length)) + 3;
    for (const m of migrations) {
      out(
        m.state === "applied"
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

  async function cmdNew(config, name) {
    const created = await newMigration(config, { name });
    out(`Created ${created.relativePath}`);
    return 0;
  }

  /** Prints progress lines as `up` works. */
  function progress(event) {
    if (event.type === "waiting_for_lock") out(`Waiting for another ${NAME} process to finish...`);
    else if (event.type === "applied") out(`${event.stem} applied ✅`);
    else if (event.type === "failed") out(`${event.stem} ERROR ❌`);
    else if (event.type === "dropped") out(`Dropped ${event.database}`);
    else if (event.type === "created") out(`Created ${event.database}`);
    else if (event.type === "seeded") out(`Seeded from ${event.file} ✅`);
    else if (event.type === "seed_skipped") out("No seed file, skipping.");
  }

  async function cmdUp(config, to) {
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

  async function cmdDb(config, sub, flags) {
    const force = Boolean(flags.force);
    const options = { force, onEvent: progress };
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
          { yes: flags.yes },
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
          { yes: flags.yes },
        );
        await reset(config, options);
        return 0;
      }
    }
  }
}
