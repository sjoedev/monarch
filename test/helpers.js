import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { withDatabase } from "../src/config.js";
import { TEST_URL_ENV } from "../src/constants.js";

const BIN = path.resolve(import.meta.dirname, "..", "bin", "acme.js");

/** Connection string of the Postgres used for integration tests, if any. */
export const adminUrl = process.env[TEST_URL_ENV];

/** Pass as the `skip` option of integration suites. */
export const skipIntegration = adminUrl ? false : `${TEST_URL_ENV} is not set; skipping integration tests`;

if (!adminUrl) console.warn(`NOTICE: ${TEST_URL_ENV} is not set; integration tests are skipped.`);

/**
 * A throwaway database plus a temp project directory, both removed by `cleanup`.
 * @param {{ createDatabase?: boolean }} [opts]
 */
export async function createSandbox({ createDatabase = true } = {}) {
  const name = `acme_test_${randomBytes(6).toString("hex")}`;
  const url = withDatabase(adminUrl, name);
  const root = await mkdtemp(path.join(tmpdir(), "acme-it-"));
  const clients = [];

  const admin = async (sql) => {
    const client = new pg.Client({ connectionString: withDatabase(adminUrl, "postgres") });
    await client.connect();
    try {
      return await client.query(sql);
    } finally {
      await client.end();
    }
  };
  if (createDatabase) await admin(`create database "${name}"`);

  const sandbox = {
    name,
    url,
    root,
    /** Writes files relative to the project root. */
    async write(files) {
      for (const [rel, content] of Object.entries(files)) {
        const file = path.join(root, rel);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content);
      }
    },
    /** Writes migrations under db/migrations. */
    migrations: (files) =>
      sandbox.write(Object.fromEntries(Object.entries(files).map(([n, c]) => [`db/migrations/${n}`, c]))),
    /** Runs the CLI as a child process. */
    run: (args, { env = {}, input } = {}) => runCli(args, { cwd: root, env: { DATABASE_URL: url, ...env }, input }),
    /** Starts the CLI and returns a promise without waiting. */
    start: (args, { env = {} } = {}) => runCli(args, { cwd: root, env: { DATABASE_URL: url, ...env } }),
    /** Runs a query against the sandbox database. */
    async query(sql, params) {
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        return await client.query(sql, params);
      } finally {
        await client.end();
      }
    },
    /** A connection kept open until cleanup. */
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

/**
 * @param {string[]} args
 * @param {{ cwd: string, env?: Record<string, string>, input?: string }} opts
 * @returns {Promise<{ code: number, stdout: string, stderr: string, output: string }>}
 */
export function runCli(args, { cwd, env = {}, input }) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN, ...args],
      { cwd, env: { ...cleanEnv(), ...env }, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr, output: stdout + stderr });
      },
    );
    child.stdin.end(input ?? "");
  });
}

/** The parent environment minus anything that would change CLI behaviour. */
function cleanEnv() {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  delete env.ACME_DEBUG;
  return env;
}
