import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { withDatabase } from "../src/config.ts";
import { TEST_URL_ENV } from "../src/constants.ts";

/** The built CLI. `pnpm test` builds it first. */
const BIN = path.resolve(import.meta.dirname, "..", "dist", "bin.js");

/** Connection string of the Postgres used for integration tests, if any. */
export const adminUrl = process.env[TEST_URL_ENV];

/** Pass as the `skip` option of integration suites. */
export const skipIntegration: string | false = adminUrl
  ? false
  : `${TEST_URL_ENV} is not set; skipping integration tests`;

if (!adminUrl) console.warn(`NOTICE: ${TEST_URL_ENV} is not set; integration tests are skipped.`);

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout followed by stderr. */
  output: string;
}

export interface RunOptions {
  env?: Record<string, string>;
}

/** A throwaway database plus a temp project directory, both removed by `cleanup`. */
export interface Sandbox {
  /** Database name. */
  name: string;
  /** Connection string for the database. */
  url: string;
  /** Project root. */
  root: string;
  /** Writes files relative to the project root. */
  write(files: Record<string, string>): Promise<void>;
  /** Writes migrations under db/migrations. */
  migrations(files: Record<string, string>): Promise<void>;
  /** Runs the CLI as a child process, with stdin closed (not a terminal). */
  run(args: string[], options?: RunOptions): Promise<CliResult>;
  /** Runs a query against the sandbox database. */
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<pg.QueryResult<R>>;
  /** A connection kept open until cleanup. */
  openConnection(): Promise<pg.Client>;
  databaseExists(): Promise<boolean>;
  cleanup(): Promise<void>;
}

export async function createSandbox({ createDatabase = true } = {}): Promise<Sandbox> {
  if (!adminUrl) throw new Error(`${TEST_URL_ENV} is not set`);
  const base = adminUrl;
  const name = `monarch_test_${randomBytes(6).toString("hex")}`;
  const url = withDatabase(base, name);
  const root = await mkdtemp(path.join(tmpdir(), "monarch-it-"));
  const clients: pg.Client[] = [];

  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: withDatabase(base, "postgres") });
    await client.connect();
    try {
      return await client.query(sql);
    } finally {
      await client.end();
    }
  };
  if (createDatabase) await admin(`create database "${name}"`);

  const sandbox: Sandbox = {
    name,
    url,
    root,
    async write(files) {
      for (const [rel, content] of Object.entries(files)) {
        const file = path.join(root, rel);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
      }
    },
    migrations: (files) =>
      sandbox.write(Object.fromEntries(Object.entries(files).map(([n, c]) => [`db/migrations/${n}`, c]))),
    run: (args, { env = {} } = {}) => runCli(args, { cwd: root, env: { DATABASE_URL: url, ...env } }),
    async query(sql, params) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        return await client.query(sql, params);
      } finally {
        await client.end();
      }
    },
    async openConnection() {
      const client = new pg.Client({ connectionString: url });
      client.on("error", () => {});
      await client.connect();
      clients.push(client);
      return client;
    },
    async databaseExists() {
      const { rows } = await admin(`select 1 from pg_database where datname = '${name}'`);
      return rows.length > 0;
    },
    async cleanup() {
      await Promise.all(clients.map((c) => c.end().catch(() => {})));
      await admin(`drop database if exists "${name}" with (force)`);
      await rm(root, { recursive: true, force: true });
    },
  };
  return sandbox;
}

export function runCli(
  args: string[],
  { cwd, env = {} }: { cwd: string; env?: Record<string, string> },
): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { cwd, env: { ...cleanEnv(), ...env }, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout, stderr, output: stdout + stderr });
      },
    );
    child.stdin?.end();
  });
}

/** The parent environment minus anything that would change CLI behaviour. */
function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.MONARCH_DEBUG;
  return env;
}
