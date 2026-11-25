import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  describeConnection,
  hostFromUrl,
  loadConfig,
  parseTableName,
  requireConnectionString,
  scrub,
  withDatabase,
} from "../src/config.ts";
import { MonarchError } from "../src/errors.ts";

const dirs: string[] = [];
async function project(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "monarch-config-"));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  return dir;
}
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const noEnv = {};

describe("defaults and precedence", () => {
  test("every setting has a default", async () => {
    const cwd = await project();
    const c = await loadConfig({ cwd, env: noEnv });
    assert.equal(c.dir, path.join(cwd, "db"));
    assert.equal(c.migrationsDir, path.join(cwd, "db", "migrations"));
    assert.equal(c.seedFile, path.join(cwd, "db", "seed.sql"));
    assert.deepEqual({ ...c.table }, { schema: null, name: "monarch_migrations", display: "monarch_migrations" });
    assert.equal(c.envFile, path.join(cwd, ".env"));
    assert.equal(c.urlEnv, "DATABASE_URL");
    assert.deepEqual([...c.allowedHosts], ["localhost", "127.0.0.1", "::1"]);
    assert.equal(c.lockTimeout, undefined);
    assert.equal(c.configFile, null);
  });

  test("monarch.json overrides defaults and flags override monarch.json", async () => {
    const cwd = await project({
      "monarch.json": JSON.stringify({ dir: "database", table: "ops.m", urlEnv: "APP_URL", lockTimeout: "5s" }),
    });
    const fromFile = await loadConfig({ cwd, env: noEnv });
    assert.equal(fromFile.dir, path.join(cwd, "database"));
    assert.equal(fromFile.table.schema, "ops");
    assert.equal(fromFile.urlEnv, "APP_URL");
    assert.equal(fromFile.lockTimeout, "5s");

    const flags = await loadConfig({
      cwd,
      env: noEnv,
      overrides: { dir: "other", table: "t", urlEnv: "X_URL", lockTimeout: "1s", envFile: "e.env" },
    });
    assert.equal(flags.dir, path.join(cwd, "other"));
    assert.equal(flags.table.name, "t");
    assert.equal(flags.urlEnv, "X_URL");
    assert.equal(flags.lockTimeout, "1s");
    assert.equal(flags.envFile, path.join(cwd, "e.env"));
  });

  test("undefined overrides are ignored", async () => {
    const cwd = await project({ "monarch.json": '{"dir":"database"}' });
    const c = await loadConfig({ cwd, env: noEnv, overrides: { dir: undefined } });
    assert.equal(c.dir, path.join(cwd, "database"));
  });

  test("paths in monarch.json resolve against its directory, flags against the cwd", async () => {
    const root = await project({ "conf/monarch.json": '{"dir":"database","envFile":"x.env"}' });
    const configPath = path.join("conf", "monarch.json");
    const fromFile = await loadConfig({ cwd: root, env: noEnv, configPath });
    assert.equal(fromFile.root, root);
    assert.equal(fromFile.dir, path.join(root, "conf", "database"));
    assert.equal(fromFile.envFile, path.join(root, "conf", "x.env"));

    const flag = await loadConfig({ cwd: root, env: noEnv, configPath, overrides: { dir: "elsewhere" } });
    assert.equal(flag.dir, path.join(root, "elsewhere"));
  });

  test("the result is frozen", async () => {
    const c = await loadConfig({ cwd: await project(), env: noEnv });
    assert.throws(() => {
      (c as { dir: string }).dir = "x";
    }, TypeError);
    assert.throws(() => (c.allowedHosts as string[]).push("evil"), TypeError);
  });
});

describe("validation", () => {
  const bad = async (settings: unknown, pattern: RegExp) => {
    const cwd = await project({ "monarch.json": typeof settings === "string" ? settings : JSON.stringify(settings) });
    await assert.rejects(loadConfig({ cwd, env: noEnv }), { code: "CONFIG_INVALID", message: pattern });
  };

  test("invalid JSON names the file", () => bad("{ nope", /monarch\.json is not valid JSON/));
  test("unknown keys are errors", () => bad({ dri: "db" }, /unknown key "dri"/));
  test("the connection string cannot live in config", () => bad({ url: "postgres://x" }, /unknown key "url"/));
  test("wrong types are errors", async () => {
    await bad({ allowedHosts: "localhost" }, /allowedHosts/);
    await bad({ allowedHosts: [1] }, /allowedHosts/);
    await bad({ dir: 3 }, /"dir" must be a non-empty string/);
    await bad({ lockTimeout: 5 }, /lockTimeout/);
    await bad([], /expected a JSON object/);
    await bad("null", /expected a JSON object/);
  });
  test("a bad table name is an error", () => bad({ table: "a.b.c" }, /Invalid table name/));

  test("a missing default config file is fine, a missing explicit one is not", async () => {
    const cwd = await project();
    await loadConfig({ cwd, env: noEnv });
    await assert.rejects(loadConfig({ cwd, env: noEnv, configPath: "nope.json" }), {
      code: "CONFIG_INVALID",
      message: /not found/,
    });
  });

  test("parseTableName", () => {
    assert.deepEqual(
      { ...parseTableName("ops.monarch_migrations") },
      {
        schema: "ops",
        name: "monarch_migrations",
        display: "ops.monarch_migrations",
      },
    );
    assert.equal(parseTableName("_t1").schema, null);
    for (const badName of ["", "1a", "a-b", "a.b.c", ".a", "a.", 'a"b', "a b", "é"]) {
      assert.throws(() => parseTableName(badName), { code: "CONFIG_INVALID" }, badName);
    }
  });
});

describe("resolving the connection string", () => {
  const url = "postgres://u:pw@db.example.com:5433/app";

  test("a real environment variable beats .env", async () => {
    const cwd = await project({ ".env": "DATABASE_URL=postgres://from-file/x\n" });
    const c = await loadConfig({ cwd, env: { DATABASE_URL: url } });
    assert.equal(c.connectionString, url);
  });

  test("falls back to .env, parsing quotes and comments", async () => {
    const cwd = await project({ ".env": '# comment\nOTHER=1\nDATABASE_URL="postgres://u:p@h/d"\n' });
    const c = await loadConfig({ cwd, env: noEnv });
    assert.equal(c.connectionString, "postgres://u:p@h/d");
  });

  test("an empty real variable falls through to .env", async () => {
    const cwd = await project({ ".env": "DATABASE_URL=postgres://u:p@h/d\n" });
    const c = await loadConfig({ cwd, env: { DATABASE_URL: "" } });
    assert.equal(c.connectionString, "postgres://u:p@h/d");
  });

  test("never writes into process.env", async () => {
    const cwd = await project({ ".env": "MONARCH_TEST_SENTINEL=1\nDATABASE_URL=postgres://u:p@h/d\n" });
    await loadConfig({ cwd, env: noEnv });
    assert.equal(process.env.MONARCH_TEST_SENTINEL, undefined);
  });

  test("honours urlEnv and envFile", async () => {
    const cwd = await project({
      ".env.local": "APP_DATABASE_URL=postgres://u:p@h/d\n",
      "monarch.json": '{"urlEnv":"APP_DATABASE_URL","envFile":".env.local"}',
    });
    const c = await loadConfig({ cwd, env: noEnv });
    assert.equal(c.connectionString, "postgres://u:p@h/d");
  });

  test("a missing .env is fine; a missing URL is only an error when needed", async () => {
    const cwd = await project();
    const c = await loadConfig({ cwd, env: noEnv });
    assert.equal(c.connectionString, undefined);
    assert.throws(() => requireConnectionString(c), {
      code: "URL_MISSING",
      message: "DATABASE_URL is not set (checked the environment and .env).",
    });
  });

  test("the missing message uses the configured name and path", async () => {
    const cwd = await project({ "monarch.json": '{"urlEnv":"APP_URL","envFile":"env/.env.local"}' });
    const c = await loadConfig({ cwd, env: noEnv });
    assert.throws(() => requireConnectionString(c), {
      message: "APP_URL is not set (checked the environment and env/.env.local).",
    });
  });
});

describe("redaction", () => {
  test("describeConnection shows user@host:port/database only", () => {
    assert.equal(
      describeConnection("postgres://app:s3cret@localhost:5432/app_dev").target,
      "app@localhost:5432/app_dev",
    );
    assert.equal(
      describeConnection("postgresql://app:s3cret@db.example.com/x?sslmode=require").target,
      "app@db.example.com:5432/x",
    );
    assert.equal(describeConnection("postgres://localhost/x").target, "localhost:5432/x");
    assert.equal(describeConnection("postgres://a%40b:p%2Fw@[::1]:6000/d%20b").target, "a@b@::1:6000/d b");
  });

  test("the target never contains the password", () => {
    const urls = [
      "postgres://app:hunter2@localhost/app",
      "postgres://app:p%40ss@localhost/app?sslmode=require",
      "postgres://app@localhost/app?password=hunter2",
    ];
    for (const u of urls) {
      const t = describeConnection(u).target;
      assert.ok(!t.includes("hunter2") && !t.includes("p%40ss") && !t.includes("p@ss"), t);
    }
  });

  test("an invalid URL is reported without echoing it", () => {
    assert.throws(
      () => describeConnection("not a url with secret"),
      (err: unknown) => {
        assert.ok(err instanceof MonarchError);
        assert.equal(err.code, "URL_INVALID");
        assert.ok(!err.message.includes("secret"));
        return true;
      },
    );
  });

  test("scrub removes the URL and password forms but leaves the user alone", () => {
    const cs = "postgres://postgres:postgres@localhost:5432/app";
    assert.equal(scrub(`failed: ${cs}`, cs), "failed: postgres@localhost:5432/app");
    assert.equal(
      scrub('password authentication failed for user "postgres"', cs),
      'password authentication failed for user "postgres"',
    );
    assert.equal(scrub("dsn postgres:postgres@x", cs), "dsn postgres:***@x");
    const q = "postgres://u@h/d?password=hunter2";
    assert.equal(scrub("x password=hunter2 y", q), "x password=*** y");
  });

  test("withDatabase swaps only the database", () => {
    assert.equal(
      withDatabase("postgres://u:p@h:1/app?sslmode=require", "postgres"),
      "postgres://u:p@h:1/postgres?sslmode=require",
    );
    assert.equal(describeConnection(withDatabase("postgres://u:p@h/app", "template1")).database, "template1");
  });
});

describe("hostFromUrl", () => {
  test("lowercases and strips IPv6 brackets", () => {
    assert.equal(hostFromUrl("postgres://u@LocalHost/d"), "localhost");
    assert.equal(hostFromUrl("postgres://u@[::1]:5432/d"), "::1");
    assert.equal(hostFromUrl("postgres://u@127.0.0.1/d"), "127.0.0.1");
  });
  test("?host= wins over the hostname", () => {
    assert.equal(hostFromUrl("postgres://u@localhost/d?host=prod.example.com"), "prod.example.com");
    assert.equal(hostFromUrl("postgres:///d?host=/var/run/postgresql"), "/var/run/postgresql");
  });
  test("no host at all is empty", () => {
    assert.equal(hostFromUrl("postgres:///d"), "");
  });
});
