import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkTarget, isHostAllowed } from "../src/admin.ts";
import { loadConfig, type Settings } from "../src/config.ts";
import type { AppliedRow } from "../src/db.ts";
import type { MigrationFile } from "../src/files.ts";
import { plan } from "../src/migrate.ts";

const file = (id: string, name = "", sum = `sum-${id}`): MigrationFile => ({
  id,
  name,
  stem: name ? `${id}-${name}` : id,
  path: `/m/${id}.sql`,
  checksum: sum,
  text: "",
  noTransaction: false,
});
const row = (id: string, name = "", sum = `sum-${id}`, at = "2026-11-10T09:31:47Z"): AppliedRow => ({
  id,
  name,
  checksum: sum,
  applied_at: new Date(at),
});

describe("plan", () => {
  test("applied and pending, in ID order", () => {
    const r = plan([file("1"), file("2"), file("3")], [row("1"), row("2")]);
    assert.deepEqual(
      r.migrations.map((m) => m.state),
      ["applied", "applied", "pending"],
    );
    assert.deepEqual(
      r.pending.map((m) => m.id),
      ["3"],
    );
    assert.deepEqual(r.problems, []);
    assert.ok(r.migrations[0]?.appliedAt instanceof Date);
    assert.equal(r.migrations[2] && "appliedAt" in r.migrations[2], false);
  });

  test("a changed checksum is drift", () => {
    const r = plan([file("1", "a", "new")], [row("1", "a", "old")]);
    assert.deepEqual(r.problems, [
      { kind: "changed", id: "1", stem: "1-a", detail: "applied 2026-11-10, file edited since" },
    ]);
  });

  test("a row without a file is missing", () => {
    const r = plan([], [row("1", "gone")]);
    assert.deepEqual(r.problems, [
      { kind: "missing", id: "1", stem: "1-gone", detail: "applied 2026-11-10, file not found" },
    ]);
  });

  test("a changed name with the same ID and checksum is not a problem", () => {
    assert.deepEqual(plan([file("1", "renamed")], [row("1", "original")]).problems, []);
  });

  test("a pending migration older than the newest applied is out of order", () => {
    const r = plan([file("1"), file("2"), file("3")], [row("1"), row("3")]);
    assert.deepEqual(
      r.problems.map((p) => [p.kind, p.id]),
      [["out_of_order", "2"]],
    );
    assert.equal(r.problems[0]?.detail, "older than latest applied 3");
  });

  test("a pending migration newer than everything applied is fine", () => {
    assert.deepEqual(plan([file("1"), file("2")], [row("1")]).problems, []);
  });

  test("the newest applied counts even when its file is gone", () => {
    const r = plan([file("1"), file("2")], [row("3")]);
    assert.deepEqual(r.problems.map((p) => p.kind).sort(), ["missing", "out_of_order", "out_of_order"]);
  });

  test("collects every problem", () => {
    const r = plan([file("1", "", "new"), file("3")], [row("1", "", "old"), row("2", "gone"), row("4")]);
    assert.deepEqual(
      r.problems.map((p) => `${p.kind}:${p.id}`),
      ["missing:2", "missing:4", "changed:1", "out_of_order:3"],
    );
  });
});

describe("host guard", () => {
  const allowed = ["localhost", "127.0.0.1", "::1"];
  test("exact matches only", () => {
    assert.equal(isHostAllowed("localhost", allowed), true);
    assert.equal(isHostAllowed("127.0.0.1", allowed), true);
    assert.equal(isHostAllowed("::1", allowed), true);
    assert.equal(isHostAllowed("prod.example.com", allowed), false);
    assert.equal(isHostAllowed("localhost.example.com", allowed), false);
    assert.equal(isHostAllowed("*", allowed), false);
    assert.equal(isHostAllowed("127.0.0.2", allowed), false);
  });
  test("Unix sockets are always allowed", () => {
    assert.equal(isHostAllowed("", []), true);
    assert.equal(isHostAllowed("/var/run/postgresql", []), true);
  });

  /** A real config for `url`, with no config file or .env in play. */
  const config = (url: string | undefined, overrides: Settings = {}) =>
    loadConfig({ cwd: import.meta.dirname, env: url ? { DATABASE_URL: url } : {}, overrides });

  test("checkTarget accepts local hosts, including bracketed IPv6", async () => {
    for (const url of [
      "postgres://u@localhost/d",
      "postgres://u@[::1]/d",
      "postgres:///d",
      "postgres:///d?host=/tmp",
    ]) {
      assert.equal(checkTarget(await config(url), { command: "db drop" }).database, "d", url);
    }
  });

  test("checkTarget refuses other hosts with the documented message", async () => {
    const c = await config("postgres://u:pw@prod-db.example.com/app");
    assert.throws(() => checkTarget(c, { command: "db drop" }), {
      code: "HOST_NOT_ALLOWED",
      message:
        "Refusing to run `db drop` against prod-db.example.com: host is not in\n" +
        "allowedHosts (localhost, 127.0.0.1, ::1). db commands are for local\n" +
        "databases. Add the host to allowedHosts in monarch.json, or pass --force.",
    });
  });

  test("?host= is what counts", async () => {
    const c = await config("postgres://u@localhost/d?host=prod.example.com");
    assert.throws(() => checkTarget(c, { command: "db seed" }), { code: "HOST_NOT_ALLOWED" });
  });

  test("force overrides the allowlist", async () => {
    const c = await config("postgres://u@prod.example.com/d");
    assert.equal(checkTarget(c, { command: "db create", force: true }).database, "d");
  });

  test("a configured allowedHosts entry is honoured", async () => {
    const c = await config("postgres://u@db/d", { allowedHosts: ["db"] });
    assert.equal(checkTarget(c, { command: "db seed" }).database, "d");
  });

  test("system databases are refused for destructive commands, even with force", async () => {
    for (const name of ["postgres", "template0", "template1"]) {
      const c = await config(`postgres://u@localhost/${name}`);
      assert.throws(() => checkTarget(c, { command: "db drop", force: true, destructive: true }), {
        code: "PROTECTED_DATABASE",
      });
    }
    // but not for seed or create
    checkTarget(await config("postgres://u@localhost/postgres"), { command: "db seed", force: true });
  });

  test("no connection string is URL_MISSING", async () => {
    const c = await config(undefined);
    assert.throws(() => checkTarget(c, { command: "db drop" }), { code: "URL_MISSING" });
  });
});
