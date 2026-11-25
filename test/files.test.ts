import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  checksum,
  createMigrationFile,
  discoverMigrations,
  FileErrors,
  formatId,
  hasNoTransactionDirective,
  normalize,
  parseFilename,
  slugify,
} from "../src/files.ts";

const dirs: string[] = [];
async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), "monarch-files-"));
  dirs.push(dir);
  return dir;
}
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

describe("slugify", () => {
  test("lowercases and joins words with single hyphens", () => {
    assert.equal(slugify("Add Users Table!"), "add-users-table");
    assert.equal(slugify("  --a__b  c--  "), "a-b-c");
    assert.equal(slugify("v2.0 Release"), "v2-0-release");
  });
  test("no name or an empty name means unnamed", () => {
    assert.equal(slugify(undefined), "");
    assert.equal(slugify(""), "");
  });
  test("a non-empty name with nothing usable is a usage error", () => {
    for (const bad of ["!!!", "  ", "---"]) {
      assert.throws(() => slugify(bad), { code: "USAGE" });
    }
  });
  test("non-ASCII letters are replaced, not transliterated", () => {
    assert.equal(slugify("café au lait"), "caf-au-lait");
    assert.throws(() => slugify("日本語"), { code: "USAGE" });
  });
});

describe("parseFilename", () => {
  test("accepts named and unnamed files", () => {
    assert.deepEqual(parseFilename("20261101120000-create-users.sql"), {
      id: "20261101120000",
      name: "create-users",
      stem: "20261101120000-create-users",
    });
    assert.deepEqual(parseFilename("20261118170422.sql"), {
      id: "20261118170422",
      name: "",
      stem: "20261118170422",
    });
  });
  test("rejects anything else", () => {
    for (const bad of [
      "2026110112000-short.sql",
      "202611011200000-long.sql",
      "20261101120000_underscore.sql",
      "20261101120000-Upper.sql",
      "20261101120000--double.sql",
      "20261101120000-trailing-.sql",
      "20261101120000-.sql",
      "20261101120000-a b.sql",
      "create-users.sql",
      "20261101120000-café.sql",
    ]) {
      assert.equal(parseFilename(bad), null, bad);
    }
  });
});

describe("normalize and checksum", () => {
  test("BOM and CRLF hash the same as clean LF", () => {
    const clean = "create table a (id int);\nselect 1;\n";
    const dirty = "﻿create table a (id int);\r\nselect 1;\r\n";
    const oldMac = "create table a (id int);\rselect 1;\n";
    assert.equal(normalize(dirty), clean);
    assert.equal(checksum(normalize(dirty)), checksum(clean));
    assert.equal(checksum(normalize(oldMac)), checksum(clean));
  });
  test("is lowercase hex sha-256", () => {
    assert.match(checksum("x"), /^[0-9a-f]{64}$/);
    assert.equal(checksum(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});

describe("hasNoTransactionDirective", () => {
  const d = "-- monarch:no-transaction";
  test("found in the header", () => {
    assert.equal(hasNoTransactionDirective(`${d}\ncreate index concurrently ...;`), true);
    assert.equal(hasNoTransactionDirective(`-- name\n\n  ${d}  \n-- more\nselect 1;`), true);
  });
  test("must match exactly", () => {
    assert.equal(hasNoTransactionDirective("-- monarch:no-transaction please\nselect 1;"), false);
    assert.equal(hasNoTransactionDirective("--monarch:no-transaction\nselect 1;"), false);
    assert.equal(hasNoTransactionDirective("-- MONARCH:no-transaction\nselect 1;"), false);
  });
  test("ignored after the first SQL line", () => {
    assert.equal(hasNoTransactionDirective(`select 1;\n${d}\n`), false);
    assert.equal(hasNoTransactionDirective(`/* block */\n${d}\nselect 1;`), false);
  });
  test("the template's own explanation does not trigger it", () => {
    assert.equal(
      hasNoTransactionDirective("-- opt out with a line reading exactly:\n--   -- monarch:no-transaction\n"),
      false,
    );
  });
});

describe("discoverMigrations", () => {
  async function project(files: Record<string, string | null>): Promise<string> {
    const root = await tempDir();
    const dir = path.join(root, "migrations");
    await mkdir(dir);
    for (const [name, content] of Object.entries(files)) {
      if (content === null) await mkdir(path.join(dir, name));
      else await writeFile(path.join(dir, name), content);
    }
    return dir;
  }

  test("returns migrations in ID order with checksums", async () => {
    const dir = await project({
      "20261110093015-add-orders.sql": "select 2;\r\n",
      "20261101120000-create-users.sql": "select 1;\n",
      "20261118170422.sql": "-- monarch:no-transaction\nvacuum;\n",
    });
    const found = await discoverMigrations(dir);
    assert.deepEqual(
      found.map((m) => m.stem),
      ["20261101120000-create-users", "20261110093015-add-orders", "20261118170422"],
    );
    assert.equal(found[1]?.text, "select 2;\n");
    assert.equal(found[1]?.checksum, checksum("select 2;\n"));
    assert.deepEqual(
      found.map((m) => m.noTransaction),
      [false, false, true],
    );
    assert.equal(found[2]?.name, "");
  });

  test("ignores non-.sql files and subdirectories", async () => {
    const dir = await project({
      ".gitkeep": "",
      "README.md": "hi",
      "20261101120000-a.sql": "select 1;",
      "archive.sql": null, // a directory, even though it ends in .sql
      old: null,
    });
    await writeFile(path.join(dir, "old", "20260101000000-x.sql"), "select 0;");
    assert.deepEqual(
      (await discoverMigrations(dir)).map((m) => m.id),
      ["20261101120000"],
    );
  });

  test("a .sql file with a bad name is an error", async () => {
    const dir = await project({ "add-users.sql": "", "20261101120000-a.sql": "" });
    await assert.rejects(discoverMigrations(dir), { code: "BAD_FILENAME", message: /add-users\.sql/ });
  });

  test("duplicate IDs are an error naming both files", async () => {
    const dir = await project({ "20261101120000-a.sql": "", "20261101120000-b.sql": "" });
    await assert.rejects(discoverMigrations(dir), {
      code: "DUPLICATE_ID",
      message: /20261101120000-a\.sql and 20261101120000-b\.sql/,
    });
  });

  test("reports every file problem at once", async () => {
    const dir = await project({ "bad.sql": "", "also-bad.sql": "" });
    await assert.rejects(discoverMigrations(dir), (err: unknown) => {
      assert.ok(err instanceof FileErrors);
      assert.equal(err.errors.length, 2);
      assert.match(err.message, /also-bad\.sql/);
      assert.match(err.message, /bad\.sql/);
      return true;
    });
  });

  test("a missing directory is an error", async () => {
    const root = await tempDir();
    await assert.rejects(discoverMigrations(path.join(root, "nope")), { code: "MIGRATION_DIR_MISSING" });
  });
});

describe("createMigrationFile", () => {
  const now = new Date("2026-11-25T14:30:00Z");

  test("formatId is a 14-digit UTC timestamp", () => {
    assert.equal(formatId(now), "20261125143000");
  });

  test("creates the directory and a named file from the template", async () => {
    const dir = path.join(await tempDir(), "db", "migrations");
    const made = await createMigrationFile(dir, { name: "Add Users Table!", now });
    assert.equal(made.stem, "20261125143000-add-users-table");
    const content = await readFile(made.path, "utf8");
    assert.match(content, /^-- 20261125143000-add-users-table\n-- Runs in a transaction\./);
    assert.match(content, /\n--   -- monarch:no-transaction\n/);
    assert.equal(hasNoTransactionDirective(normalize(content)), false);
  });

  test("an unnamed file is just the ID", async () => {
    const dir = await tempDir();
    const made = await createMigrationFile(dir, { now });
    assert.equal(path.basename(made.path), "20261125143000.sql");
    assert.match(await readFile(made.path, "utf8"), /^-- 20261125143000\n/);
  });

  test("a taken ID moves forward a second at a time", async () => {
    const dir = await tempDir();
    const a = await createMigrationFile(dir, { name: "one", now });
    const b = await createMigrationFile(dir, { name: "two", now });
    const c = await createMigrationFile(dir, { now });
    assert.deepEqual([a.id, b.id, c.id], ["20261125143000", "20261125143001", "20261125143002"]);
  });

  test("never overwrites", async () => {
    const dir = await tempDir();
    const a = await createMigrationFile(dir, { name: "x", now });
    await writeFile(a.path, "precious");
    await createMigrationFile(dir, { name: "x", now });
    assert.equal(await readFile(a.path, "utf8"), "precious");
  });

  test("a bad name is a usage error and creates nothing", async () => {
    const dir = path.join(await tempDir(), "migrations");
    await assert.rejects(createMigrationFile(dir, { name: "!!!", now }), { code: "USAGE" });
  });
});
