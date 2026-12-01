import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import {
  createDatabase,
  dropDatabase,
  HistoryError,
  loadConfig,
  MigrationFailedError,
  ping,
  reset,
  seed,
  status,
  up,
  type Settings,
  type UpEvent,
} from "../src/index.ts";
import { createSandbox, skipIntegration, type Sandbox } from "./helpers.ts";

type Fixture = readonly [filename: string, sql: string];

const CREATE_USERS: Fixture = [
  "20261101120000-create-users.sql",
  "create table users (id serial primary key, name text);\n",
];
const ADD_ORDERS: Fixture = [
  "20261110093015-add-orders.sql",
  "create table orders (id serial primary key, user_id int references users (id));\n",
];
const ADD_INDEX: Fixture = ["20261125143000-add-index.sql", "create index orders_user_id_idx on orders (user_id);\n"];
const three = () => Object.fromEntries([CREATE_USERS, ADD_ORDERS, ADD_INDEX]);

let sb: Sandbox; // set by beforeEach; the suites are skipped without a database
beforeEach(async () => {
  if (!skipIntegration) sb = await createSandbox();
});
afterEach(async () => {
  if (!skipIntegration) await sb.cleanup();
});

const rows = async (table = "monarch_migrations") =>
  (await sb.query<{ id: string; name: string }>(`select id, name from ${table} order by id`)).rows;
const tableExists = async (name: string) =>
  (await sb.query<{ present: boolean }>("select to_regclass($1) is not null as present", [name])).rows[0]?.present;
const count = async (table: string) =>
  (await sb.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]?.n;

describe("integration: connection", { skip: skipIntegration }, () => {
  test("1. ping succeeds; a bad password fails with exit 1 and never prints the password", async () => {
    const ok = await sb.run(["ping"]);
    assert.equal(ok.code, 0, ok.output);
    assert.match(
      ok.stdout,
      new RegExp(`^Connected to \\w+@localhost:\\d+/${sb.name} \\(PostgreSQL \\d+(\\.\\d+)?\\) ✅\n$`),
    );

    const url = new URL(sb.url);
    url.password = "wrong-pw-s3cr3t";
    const bad = await sb.run(["ping"], { env: { DATABASE_URL: url.toString() } });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /^error: Could not connect to \w+@localhost:\d+\/monarch_test_/);
    assert.ok(!bad.output.includes("wrong-pw-s3cr3t"), bad.output);
  });

  test("a missing URL is a clear failure", async () => {
    const r = await sb.run(["ping"], { env: { DATABASE_URL: "" } });
    assert.equal(r.code, 1);
    assert.equal(r.stderr, "error: DATABASE_URL is not set (checked the environment and .env).\n");
  });

  test("works with only db/migrations and DATABASE_URL in .env, no monarch.json", async () => {
    await sb.write({ ".env": `DATABASE_URL=${sb.url}\n` });
    await sb.migrations(three());
    const r = await sb.run(["up"], { env: { DATABASE_URL: "" } });
    assert.equal(r.code, 0, r.output);
    assert.equal((await rows()).length, 3);
  });
});

describe("integration: up and status", { skip: skipIntegration }, () => {
  test("2. fresh database: up creates the table and applies 3 migrations in order", async () => {
    await sb.migrations(three());
    const r = await sb.run(["up"]);
    assert.equal(r.code, 0, r.output);
    assert.equal(
      r.stdout,
      [
        "20261101120000-create-users applied ✅",
        "20261110093015-add-orders applied ✅",
        "20261125143000-add-index applied ✅",
        "3 applied.",
        "",
      ].join("\n"),
    );
    const applied = await sb.query("select id, name, checksum, applied_at from monarch_migrations order by id");
    assert.deepEqual(
      applied.rows.map((x) => [x.id, x.name]),
      [
        ["20261101120000", "create-users"],
        ["20261110093015", "add-orders"],
        ["20261125143000", "add-index"],
      ],
    );
    assert.match(applied.rows[0]?.checksum ?? "", /^[0-9a-f]{64}$/);
  });

  test("3. a second up has nothing to do", async () => {
    await sb.migrations(three());
    await sb.run(["up"]);
    const r = await sb.run(["up"]);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, "Nothing to apply. Database is up to date.\n");
  });

  test("status output format", async () => {
    await sb.migrations(three());
    await sb.run(["up", "--to", "20261110093015"]);
    const r = await sb.run(["status"]);
    assert.equal(r.code, 0);
    const lines = r.stdout.split("\n");
    assert.match(lines[0] ?? "", /^20261101120000-create-users {3}applied {2}\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ$/);
    assert.match(lines[1] ?? "", /^20261110093015-add-orders {5}applied {2}\d{4}-\d\d-\d\d \d\d:\d\d:\d\dZ$/);
    assert.equal(lines[2], "20261125143000-add-index      pending");
    assert.deepEqual(lines.slice(3), ["", "2 applied, 1 pending", ""]);
  });

  test("status before the table exists: everything pending, nothing created", async () => {
    await sb.migrations(three());
    const r = await sb.run(["status"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /0 applied, 3 pending/);
    assert.equal(await tableExists("monarch_migrations"), false);
  });

  test("4. up --to the middle ID applies 2 of 3; status shows 1 pending; --check exits 1", async () => {
    await sb.migrations(three());
    const r = await sb.run(["up", "--to", "20261110093015"]);
    assert.equal(r.code, 0, r.output);
    assert.match(r.stdout, /2 applied\.\n$/);
    assert.equal((await rows()).length, 2);

    const s = await sb.run(["status"]);
    assert.equal(s.code, 0);
    assert.match(s.stdout, /2 applied, 1 pending/);
    assert.equal((await sb.run(["status", "--check"])).code, 1);
  });

  test("status --check exits 0 when nothing is pending", async () => {
    await sb.migrations(three());
    await sb.run(["up"]);
    assert.equal((await sb.run(["status", "--check"])).code, 0);
  });

  test("up --to: unknown ID and malformed ID are usage errors; applied ID is a no-op", async () => {
    await sb.migrations(three());
    const unknown = await sb.run(["up", "--to", "20990101000000"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /No migration file with ID 20990101000000/);
    assert.equal((await sb.run(["up", "--to", "nope"])).code, 2);
    assert.equal(await tableExists("monarch_migrations"), false, "usage errors must not touch the database");

    await sb.run(["up"]);
    const again = await sb.run(["up", "--to", "20261101120000"]);
    assert.equal(again.code, 0);
    assert.equal(again.stdout, "20261101120000-create-users is already applied. Nothing to do.\n");
  });

  test("5. a failing migration: earlier ones stay, it leaves nothing, later ones are not attempted", async () => {
    await sb.migrations({
      ...Object.fromEntries([CREATE_USERS]),
      "20261110093015-add-orders.sql":
        "create table half_done (id int);\ninsert into half_done (user_id) values (1);\n",
      ...Object.fromEntries([ADD_INDEX]),
    });
    const r = await sb.run(["up"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /^20261101120000-create-users applied ✅\n20261110093015-add-orders ERROR ❌\n$/);
    assert.match(r.stderr, /error: column "user_id" of relation "half_done" does not exist \[42703\]/);
    assert.match(r.stderr, /  at db\/migrations\/20261110093015-add-orders\.sql:2:24/);
    assert.match(r.stderr, /  2 \| insert into half_done \(user_id\) values \(1\);\n {4}\| {24}\^/);
    assert.match(r.stderr, /1 applied, 1 failed\. Later migrations were not attempted\./);

    assert.deepEqual(await rows(), [{ id: "20261101120000", name: "create-users" }]);
    assert.equal(await tableExists("half_done"), false);
    assert.equal(await tableExists("orders"), false);
  });

  test("6. editing an applied file: status reports changed, up refuses, nothing applied", async () => {
    await sb.migrations({ ...Object.fromEntries([CREATE_USERS]) });
    await sb.run(["up"]);
    await sb.migrations({ [CREATE_USERS[0]]: "create table users (id int);\n", [ADD_ORDERS[0]]: ADD_ORDERS[1] });

    const s = await sb.run(["status"]);
    assert.equal(s.code, 1);
    assert.match(
      s.stdout,
      /Problems:\n {2}changed {7}20261101120000-create-users \(applied \d{4}-\d\d-\d\d, file edited since\)/,
    );

    const r = await sb.run(["up"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Changed migration: 20261101120000-create-users/);
    assert.equal((await rows()).length, 1);
    assert.equal(await tableExists("orders"), false);
  });

  test("a CRLF checkout of an applied file is not drift", async () => {
    await sb.migrations({ [CREATE_USERS[0]]: CREATE_USERS[1] });
    await sb.run(["up"]);
    await sb.migrations({ [CREATE_USERS[0]]: `\uFEFF${CREATE_USERS[1].replace(/\n/g, "\r\n")}` });
    const s = await sb.run(["status", "--check"]);
    assert.equal(s.code, 0, s.output);
  });

  test("7. deleting an applied file: missing, same refusal", async () => {
    await sb.migrations({ ...Object.fromEntries([CREATE_USERS, ADD_ORDERS]) });
    await sb.run(["up"]);
    const { rm } = await import("node:fs/promises");
    await rm(path.join(sb.root, "db/migrations", CREATE_USERS[0]));
    await sb.migrations({ [ADD_INDEX[0]]: ADD_INDEX[1] });

    const s = await sb.run(["status"]);
    assert.equal(s.code, 1);
    assert.match(s.stdout, /missing {7}20261101120000-create-users \(applied \d{4}-\d\d-\d\d, file not found\)/);
    const r = await sb.run(["up"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Missing migration: 20261101120000-create-users/);
    assert.equal((await rows()).length, 2);
  });

  test("8. a file older than the latest applied is out of order, with the rename hint", async () => {
    await sb.migrations({ ...Object.fromEntries([CREATE_USERS, ADD_ORDERS]) });
    await sb.run(["up"]);
    await sb.migrations({ "20261105080000-add-tags.sql": "create table tags (id int);\n" });

    const s = await sb.run(["status"]);
    assert.equal(s.code, 1);
    assert.match(
      s.stdout,
      /Problems:\n {2}out of order {2}20261105080000-add-tags \(older than latest applied 20261110093015\)/,
    );
    const r = await sb.run(["up"]);
    assert.equal(r.code, 1);
    assert.equal(
      r.stderr,
      "error: Out-of-order migration: 20261105080000-add-tags is older than the latest\n" +
        "applied migration (20261110093015). Rename it with a newer timestamp,\n" +
        "for example by moving its contents into a file from `monarch new add-tags`.\n" +
        "In dev, then run `monarch db reset`.\n",
    );
    assert.equal(await tableExists("tags"), false);
  });

  test("all problems are reported together", async () => {
    await sb.migrations({ ...Object.fromEntries([CREATE_USERS, ADD_ORDERS]) });
    await sb.run(["up"]);
    await sb.migrations({
      [CREATE_USERS[0]]: "-- edited\n",
      "20261105080000-add-tags.sql": "select 1;\n",
    });
    const r = await sb.run(["up"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Changed migration: 20261101120000-create-users/);
    assert.match(r.stderr, /Out-of-order migration: 20261105080000-add-tags/);
  });

  test("file errors are reported before connecting", async () => {
    await sb.migrations({ "oops.sql": "select 1;" });
    const r = await sb.run(["up"], { env: { DATABASE_URL: "postgres://u:p@127.0.0.1:1/none" } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Bad migration filename: oops\.sql/);
    assert.ok(!r.stderr.includes("connect"));
  });

  test("a missing migrations directory is an error for up and status", async () => {
    for (const cmd of ["up", "status"]) {
      const r = await sb.run([cmd]);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /Migrations directory not found/);
    }
  });

  test("9. no-transaction directive allows create index concurrently; without it the same statement fails cleanly", async () => {
    await sb.migrations({
      ...Object.fromEntries([CREATE_USERS, ADD_ORDERS]),
      "20261120000000-concurrent-index.sql":
        "-- monarch:no-transaction\ncreate index concurrently if not exists orders_user_id_idx on orders (user_id);\n",
    });
    const ok = await sb.run(["up"]);
    assert.equal(ok.code, 0, ok.output);
    assert.equal((await rows()).length, 3);
    assert.equal(await tableExists("orders_user_id_idx"), true);

    await sb.migrations({
      "20261121000000-no-directive.sql": "create index concurrently orders_other_idx on orders (user_id);\n",
    });
    const bad = await sb.run(["up"]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /20261121000000-no-directive ERROR ❌/);
    assert.match(bad.stderr, /CREATE INDEX CONCURRENTLY cannot run inside a transaction block/i);
    assert.equal((await rows()).length, 3);
    assert.equal(await tableExists("orders_other_idx"), false);
  });

  test("10. two concurrent ups apply each migration exactly once, and one waits", async () => {
    await sb.migrations({
      "20261101120000-slow.sql": "select pg_sleep(2);\ncreate table slow_done (id int);\n",
      [ADD_ORDERS[0]]: "create table orders (id int, user_id int);\n",
      [ADD_INDEX[0]]: ADD_INDEX[1],
    });
    const [a, b] = await Promise.all([sb.run(["up"]), sb.run(["up"])]);
    assert.equal(a.code, 0, a.output);
    assert.equal(b.code, 0, b.output);

    const all = a.stdout + b.stdout;
    for (const stem of ["20261101120000-slow", "20261110093015-add-orders", "20261125143000-add-index"]) {
      assert.equal(all.split(`${stem} applied ✅`).length - 1, 1, `${stem} applied once:\n${all}`);
    }
    assert.equal(all.split("Waiting for another Monarch process to finish...").length - 1, 1, all);
    assert.equal((await rows()).length, 3);
  });

  test("lockTimeout applies to migration statements, not the wait for the lock", async () => {
    await sb.migrations({
      [CREATE_USERS[0]]: CREATE_USERS[1],
      "20261110093015-needs-lock.sql": "alter table users add column email text;\n",
    });
    await sb.run(["up", "--to", "20261101120000"]);

    const holder = await sb.openConnection();
    await holder.query("begin");
    await holder.query("lock table users in access exclusive mode");
    const r = await sb.run(["up", "--lock-timeout", "300ms"]);
    await holder.query("rollback");
    assert.equal(r.code, 1);
    assert.match(r.stderr, /canceling statement due to lock timeout \[55P03\]/);
    assert.equal((await rows()).length, 1);

    const retry = await sb.run(["up", "--lock-timeout", "300ms"]);
    assert.equal(retry.code, 0, retry.output);
  });

  test("an invalid lockTimeout is a config error", async () => {
    await sb.migrations({ [CREATE_USERS[0]]: CREATE_USERS[1] });
    const r = await sb.run(["up", "--lock-timeout", "soon"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Invalid lockTimeout "soon"/);
  });

  test("11. a schema-qualified table creates the schema; set search_path does not break bookkeeping", async () => {
    await sb.write({ "monarch.json": JSON.stringify({ table: "ops.monarch_migrations" }) });
    await sb.migrations({
      "20261101120000-first.sql": "set search_path to pg_catalog;\ncreate table public.a (id int);\n",
      "20261110093015-second.sql": "create table public.b (id int);\n",
    });
    const r = await sb.run(["up"]);
    assert.equal(r.code, 0, r.output);
    assert.equal((await rows("ops.monarch_migrations")).length, 2);
    assert.equal(await tableExists("public.b"), true);
    assert.equal((await sb.run(["status", "--check"])).code, 0);
  });

  test("an unqualified table is also safe from search_path changes", async () => {
    await sb.migrations({
      "20261101120000-first.sql": "create schema other;\nset search_path to other;\ncreate table public.a (id int);\n",
      "20261110093015-second.sql": "create table public.b (id int);\n",
    });
    const r = await sb.run(["up"]);
    assert.equal(r.code, 0, r.output);
    assert.equal(await count("public.monarch_migrations"), 2);
  });

  test("--table and the config file name the same table", async () => {
    await sb.migrations({ [CREATE_USERS[0]]: CREATE_USERS[1] });
    await sb.run(["up", "--table", "custom_log"]);
    assert.equal(await tableExists("custom_log"), true);
    assert.equal(await tableExists("monarch_migrations"), false);
  });

  test("a migration file with unicode and an error after it reports the right column", async () => {
    await sb.migrations({ "20261101120000-uni.sql": "select '😀', nope;\n" });
    const r = await sb.run(["up"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /uni\.sql:1:13/);
  });
});

describe("integration: dev commands", { skip: skipIntegration }, () => {
  test("12. db create twice exits 1; db drop on a missing database exits 0", async () => {
    await sb.cleanup(); // start without the database
    sb = await createSandbox({ createDatabase: false });
    const first = await sb.run(["db", "create"]);
    assert.equal(first.code, 0, first.output);
    assert.equal(first.stdout, `Created ${sb.name}\n`);
    assert.equal(await sb.databaseExists(), true);

    const second = await sb.run(["db", "create"]);
    assert.equal(second.code, 1);
    assert.equal(second.stderr, `error: Database ${sb.name} already exists.\n`);

    const drop = await sb.run(["db", "drop", "--yes"]);
    assert.equal(drop.code, 0);
    assert.equal(drop.stdout, `Dropped ${sb.name}\n`);
    const again = await sb.run(["db", "drop", "--yes"]);
    assert.equal(again.code, 0);
    assert.equal(again.stdout, `Database ${sb.name} does not exist.\n`);
  });

  test("13. db reset --yes works with an open connection and seeds; without seed.sql it says so", async () => {
    await sb.migrations({ ...Object.fromEntries([CREATE_USERS, ADD_ORDERS]) });
    await sb.run(["up"]);
    await sb.write({ "db/seed.sql": "insert into users (name) values ('ada'), ('grace');\n" });
    await sb.openConnection();

    const r = await sb.run(["db", "reset", "--yes"]);
    assert.equal(r.code, 0, r.output);
    assert.equal(
      r.stdout,
      [
        `Dropped ${sb.name}`,
        `Created ${sb.name}`,
        "20261101120000-create-users applied ✅",
        "20261110093015-add-orders applied ✅",
        "Seeded from db/seed.sql ✅",
        "",
      ].join("\n"),
    );
    assert.equal(await count("users"), 2);

    const { rm } = await import("node:fs/promises");
    await rm(path.join(sb.root, "db/seed.sql"));
    const noSeed = await sb.run(["db", "reset", "--yes"]);
    assert.equal(noSeed.code, 0, noSeed.output);
    assert.match(noSeed.stdout, /No seed file, skipping\.\n$/);
    assert.equal(await count("users"), 0);
  });

  test("db reset builds a database that does not exist yet", async () => {
    await sb.cleanup();
    sb = await createSandbox({ createDatabase: false });
    await sb.migrations({ [CREATE_USERS[0]]: CREATE_USERS[1] });
    const r = await sb.run(["db", "reset", "--yes"]);
    assert.equal(r.code, 0, r.output);
    assert.ok(!r.stdout.includes("Dropped"));
    assert.match(r.stdout, new RegExp(`^Created ${sb.name}\n20261101120000-create-users applied ✅\n`));
  });

  test("db reset validates migration files before dropping anything", async () => {
    await sb.migrations({ [CREATE_USERS[0]]: CREATE_USERS[1] });
    await sb.run(["up"]);
    await sb.migrations({ "broken.sql": "select 1;" });
    const r = await sb.run(["db", "reset", "--yes"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Bad migration filename/);
    assert.equal(await tableExists("users"), true, "database must be untouched");
  });

  test("db reset reports a failing migration like up", async () => {
    await sb.migrations({ "20261101120000-bad.sql": "select nope;\n" });
    const r = await sb.run(["db", "reset", "--yes"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /20261101120000-bad ERROR ❌/);
    assert.match(r.stderr, /0 applied, 1 failed\./);
  });

  test("db seed runs in one transaction and shows errors with location", async () => {
    await sb.migrations({ [CREATE_USERS[0]]: CREATE_USERS[1] });
    await sb.run(["up"]);
    const missing = await sb.run(["db", "seed"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Seed file not found: db\/seed\.sql/);

    await sb.write({
      "db/seed.sql": "insert into users (name) values ('a');\ninsert into users (nme) values ('b');\n",
    });
    const bad = await sb.run(["db", "seed"]);
    assert.equal(bad.code, 1);
    assert.match(
      bad.stderr,
      /error: column "nme" of relation "users" does not exist \[42703\]\n {2}at db\/seed\.sql:2:/,
    );
    assert.equal(await count("users"), 0, "rolled back");

    await sb.write({ "db/seed.sql": "insert into users (name) values ('a');\n" });
    const ok = await sb.run(["db", "seed"]);
    assert.equal(ok.code, 0, ok.output);
    assert.equal(ok.stdout, "Seeded from db/seed.sql ✅\n");
  });

  test("14. db commands refuse hosts off the allowlist, and need --yes outside a terminal", async () => {
    const prod = "postgres://app:s3cr3t-pw@prod-db.example.com:5432/app";
    const refused = await sb.run(["db", "drop", "--yes"], { env: { DATABASE_URL: prod } });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /^error: Refusing to run `db drop` against prod-db\.example\.com: host is not in\n/);
    assert.ok(!refused.output.includes("s3cr3t-pw"));
    for (const sub of ["create", "seed", "reset"]) {
      const r = await sb.run(["db", sub, "--yes"], { env: { DATABASE_URL: prod } });
      assert.equal(r.code, 1, sub);
      assert.match(r.stderr, /Refusing to run/, sub);
    }

    // On the allowlist but no terminal and no --yes: refuse, drop nothing.
    for (const sub of ["drop", "reset"]) {
      const r = await sb.run(["db", sub]);
      assert.equal(r.code, 1, sub);
      assert.match(r.stderr, /without confirmation: not running in a terminal\. Pass --yes/, sub);
    }
    assert.equal(await sb.databaseExists(), true);
  });

  test("--force alone does not imply --yes", async () => {
    const r = await sb.run(["db", "drop", "--force"]);
    assert.equal(r.code, 1);
    assert.equal(await sb.databaseExists(), true);
  });

  test("allowedHosts in monarch.json admits another host name", async () => {
    // 127.0.0.2 is not on the default list; with it listed the guard passes
    // and the command goes on to connect (and here, fail to authenticate or connect).
    const url = new URL(sb.url);
    url.hostname = "127.0.0.2";
    const refused = await sb.run(["db", "create"], { env: { DATABASE_URL: url.toString() } });
    assert.match(refused.stderr, /Refusing to run/);

    await sb.write({ "monarch.json": JSON.stringify({ allowedHosts: ["127.0.0.2"] }) });
    const allowed = await sb.run(["db", "create"], { env: { DATABASE_URL: url.toString() } });
    assert.doesNotMatch(allowed.stderr, /Refusing to run/);
  });

  test("system databases are never dropped, even with --force --yes", async () => {
    const url = new URL(sb.url);
    url.pathname = "/postgres";
    for (const sub of ["drop", "reset"]) {
      const r = await sb.run(["db", sub, "--force", "--yes"], { env: { DATABASE_URL: url.toString() } });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /system database/);
    }
  });
});

describe("integration: new", { skip: skipIntegration }, () => {
  test("15. new twice in the same second gives two distinct IDs", async () => {
    const [a, b] = await Promise.all([sb.run(["new", "first"]), sb.run(["new", "second"])]);
    const second = await sb.run(["new"]);
    const ids = [a, b, second].map((r) => {
      assert.equal(r.code, 0, r.output);
      const id = /Created db\/migrations\/(\d{14})/.exec(r.stdout)?.[1];
      assert.ok(id, r.stdout);
      return id;
    });
    assert.equal(new Set(ids).size, 3, ids.join(", "));
  });

  test("new works without a database URL and creates the directory", async () => {
    const r = await sb.run(["new", "Add Users Table!"], { env: { DATABASE_URL: "" } });
    assert.equal(r.code, 0, r.output);
    assert.match(r.stdout, /^Created db\/migrations\/\d{14}-add-users-table\.sql\n$/);
    const file = /Created (\S+)/.exec(r.stdout)?.[1];
    assert.ok(file, r.stdout);
    assert.match(await readFile(path.join(sb.root, file), "utf8"), /^-- \d{14}-add-users-table\n/);
  });

  test("a name that slugs to nothing exits 2", async () => {
    const r = await sb.run(["new", "!!!"]);
    assert.equal(r.code, 2);
  });
});

describe("integration: programmatic API", { skip: skipIntegration }, () => {
  const load = (overrides?: Settings) => loadConfig({ cwd: sb.root, env: { DATABASE_URL: sb.url }, overrides });

  test("loadConfig, ping, up, status", async () => {
    await sb.migrations(three());
    const config = await load();
    assert.equal((await ping(config)).database, sb.name);

    const events: string[] = [];
    const result = await up(config, { onEvent: (e) => events.push(e.type) });
    assert.deepEqual(result.applied, [
      "20261101120000-create-users",
      "20261110093015-add-orders",
      "20261125143000-add-index",
    ]);
    assert.deepEqual(events, ["applied", "applied", "applied"]);

    const s = await status(config);
    assert.deepEqual(s.problems, []);
    assert.deepEqual(
      s.migrations.map((m) => m.state),
      ["applied", "applied", "applied"],
    );
    assert.ok(s.migrations[0]?.appliedAt instanceof Date);
    assert.equal(s.migrations[0]?.path, path.join(sb.root, "db/migrations", CREATE_USERS[0]));
  });

  test("up throws an MonarchError carrying applied and failed", async () => {
    await sb.migrations({
      [CREATE_USERS[0]]: CREATE_USERS[1],
      "20261110093015-bad.sql": "select nope;\n",
      [ADD_INDEX[0]]: ADD_INDEX[1],
    });
    const config = await load();
    const events: UpEvent[] = [];
    await assert.rejects(up(config, { onEvent: (e) => events.push(e) }), (err: unknown) => {
      assert.ok(err instanceof MigrationFailedError);
      assert.equal(err.name, "MonarchError");
      assert.equal(err.code, "MIGRATION_FAILED");
      assert.deepEqual(err.applied, ["20261101120000-create-users"]);
      assert.equal(err.failed, "20261110093015-bad");
      assert.equal(err.remaining, 1);
      return true;
    });
    assert.deepEqual(
      events.map((e) => e.type),
      ["applied", "failed"],
    );
  });

  test("up with drift throws DRIFT with the problems and runs nothing", async () => {
    await sb.migrations({ [CREATE_USERS[0]]: CREATE_USERS[1] });
    const config = await load();
    await up(config);
    await writeFile(path.join(sb.root, "db/migrations", CREATE_USERS[0]), "select 1;\n");
    await assert.rejects(up(config), (err: unknown) => {
      assert.ok(err instanceof HistoryError);
      assert.equal(err.code, "DRIFT");
      assert.deepEqual(
        err.problems.map((p) => p.kind),
        ["changed"],
      );
      return true;
    });
  });

  test("reset(config, { force: false }) rebuilds a throwaway test database without prompting", async () => {
    await sb.migrations(three());
    await sb.write({ "db/seed.sql": "insert into users (name) values ('ada');\n" });
    const config = await load();
    await up(config);
    const events: string[] = [];
    const result = await reset(config, { force: false, onEvent: (e) => events.push(e.type) });
    assert.equal(result.dropped, true);
    assert.equal(result.seeded, true);
    assert.equal(result.applied.length, 3);
    assert.deepEqual(events, ["dropped", "created", "applied", "applied", "applied", "seeded"]);
  });

  test("the host guard protects API callers too", async () => {
    const config = await loadConfig({ cwd: sb.root, env: { DATABASE_URL: "postgres://u:p@prod.example.com/app" } });
    for (const fn of [createDatabase, dropDatabase, seed, reset]) {
      await assert.rejects(fn(config, { force: false }), { code: "HOST_NOT_ALLOWED" });
    }
  });
});
