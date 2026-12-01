import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, test } from "node:test";
import { main, type Io } from "../src/cli.ts";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "monarch-cli-"));
  dirs.push(dir);
  return dir;
}
after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

/** Runs main() with captured output. */
async function run(argv: string[], { env = {}, stdin, cwd }: Pick<Io, "env" | "stdin" | "cwd"> = {}) {
  let stdout = "";
  let stderr = "";
  const code = await main(argv, {
    cwd: cwd ?? (await tempDir()),
    env,
    stdin,
    stdout: { write: (s) => (stdout += s) },
    stderr: { write: (s) => (stderr += s) },
  });
  return { code, stdout, stderr };
}

/** A stdin that looks like a terminal and answers prompts with `answer`. */
function terminal(answer: string) {
  const stream = Object.assign(new PassThrough(), { isTTY: true });
  stream.end(`${answer}\n`);
  return stream;
}

describe("usage errors exit 2 and print usage to stderr", () => {
  for (const argv of [
    [],
    ["bogus"],
    ["--nope"],
    ["up", "--to"],
    ["up", "extra"],
    ["status", "--to", "1"],
    ["up", "--check"],
    ["new", "a", "b"],
    ["db"],
    ["db", "explode"],
    ["db", "drop", "extra"],
    ["ping", "--url", "postgres://x"],
  ]) {
    test(`monarch ${argv.join(" ")}`, async () => {
      const r = await run(argv);
      assert.equal(r.code, 2, r.stderr);
      assert.equal(r.stdout, "");
      assert.match(r.stderr, /^error: /);
      assert.match(r.stderr, /Usage: monarch <command>/);
    });
  }

  test("there is no --url flag", async () => {
    const r = await run(["ping", "--url", "postgres://x"]);
    assert.match(r.stderr, /Unknown option '--url'/);
  });
});

describe("help and version", () => {
  test("--help prints usage to stdout and exits 0", async () => {
    const r = await run(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Usage: monarch <command>/);
    assert.equal(r.stderr, "");
  });
  test("--version prints the package version", async () => {
    const r = await run(["--version"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^\d+\.\d+\.\d+\n$/);
  });

  test("--help keeps the init description on the same line as its label", async () => {
    const r = await run(["--help"]);
    const line = r.stdout.split("\n").find((l) => l.includes("init [--seed] [--config]"));
    assert.ok(line, "no init entry in help");
    assert.match(line, /Create the migrations folder/);
  });

  test("--help aligns every Commands and Options description in one column", async () => {
    const r = await run(["--help"]);
    const lines = r.stdout.split("\n");
    const columns = new Set<number>();
    for (const heading of ["Commands:", "Options:"]) {
      const start = lines.indexOf(heading);
      assert.notEqual(start, -1, `no ${heading} section`);
      for (const line of lines.slice(start + 1)) {
        if (line === "") break;
        const entry = /^ {2}(\S.*?) {2,}(\S.*)$/.exec(line);
        assert.ok(entry, `entry needs a label and a description separated by 2+ spaces: ${JSON.stringify(line)}`);
        columns.add(line.length - entry[2]!.length);
      }
    }
    assert.equal(columns.size, 1, `descriptions start at columns ${[...columns].join(", ")}`);
  });
});

describe("new", () => {
  test("creates a file and prints its relative path, with no database URL", async () => {
    const cwd = await tempDir();
    const r = await run(["new", "Add Users Table!"], { cwd });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^Created db\/migrations\/\d{14}-add-users-table\.sql\n$/);
    assert.equal((await readdir(path.join(cwd, "db", "migrations"))).length, 1);
  });

  test("with no name the file is unnamed", async () => {
    const r = await run(["new"]);
    assert.match(r.stdout, /^Created db\/migrations\/\d{14}\.sql\n$/);
  });

  test("an empty name is also unnamed", async () => {
    const r = await run(["new", ""]);
    assert.match(r.stdout, /^Created db\/migrations\/\d{14}\.sql\n$/);
  });

  test("a name that slugs to nothing is a usage error and writes nothing", async () => {
    const cwd = await tempDir();
    const r = await run(["new", "!!!"], { cwd });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /error: The name "!!!" has no letters or digits/);
    assert.deepEqual(await readdir(cwd), []);
  });

  test("honours --dir and monarch.json", async () => {
    const cwd = await tempDir();
    const flag = await run(["new", "x", "--dir", "database"], { cwd });
    assert.match(flag.stdout, /^Created database\/migrations\//);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(cwd, "monarch.json"), JSON.stringify({ dir: "from-config" }));
    const file = await run(["new", "y"], { cwd });
    assert.match(file.stdout, /^Created from-config\/migrations\//);
  });

  test("a bad monarch.json is reported with its name", async () => {
    const cwd = await tempDir();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(cwd, "monarch.json"), '{"dri": "x"}');
    const r = await run(["new"], { cwd });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /monarch\.json: unknown key "dri"/);
  });
});

describe("commands that need a database", () => {
  const url = "postgres://app:s3cr3t-pw@localhost:1/app";

  test("a missing URL is reported before anything else", async () => {
    for (const argv of [["ping"], ["status"], ["up"], ["db", "create"]]) {
      const r = await run(argv);
      assert.equal(r.code, 1, argv.join(" "));
    }
    const r = await run(["ping"]);
    assert.equal(r.stderr, "error: DATABASE_URL is not set (checked the environment and .env).\n");
  });

  test("--url-env and --env-file change where the URL is read from", async () => {
    const r = await run(["ping", "--url-env", "APP_URL"], { env: { DATABASE_URL: url } });
    assert.equal(r.stderr, "error: APP_URL is not set (checked the environment and .env).\n");
    const r2 = await run(["ping", "--env-file", "config/.env.local"]);
    assert.match(r2.stderr, /checked the environment and config\/\.env\.local\)/);
  });

  test("connection failures show the redacted target and never the password", async () => {
    const r = await run(["ping"], { env: { DATABASE_URL: url } });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^error: Could not connect to app@localhost:1\/app: /);
    assert.ok(!r.stderr.includes("s3cr3t-pw"));
  });

  test("a malformed URL is reported without echoing it", async () => {
    const r = await run(["ping"], { env: { DATABASE_URL: "not a url, pw=s3cr3t-pw" } });
    assert.equal(r.code, 1);
    assert.ok(!r.stderr.includes("s3cr3t-pw"));
  });
});

describe("db drop and db reset confirmation", () => {
  const url = "postgres://app:s3cr3t-pw@localhost:1/app_dev";

  test("a terminal user answering no aborts with exit 1", async () => {
    for (const answer of ["n", "", "maybe", "no"]) {
      const r = await run(["db", "drop"], { env: { DATABASE_URL: url }, stdin: terminal(answer) });
      assert.equal(r.code, 1, answer);
      assert.equal(r.stderr, "Aborted.\n", answer);
      assert.match(r.stdout, /^This will DROP app_dev on localhost:1\. Continue\? \[y\/N\] /);
    }
  });

  test("y or yes in any case goes ahead", async () => {
    for (const answer of ["y", "YES", "Yes"]) {
      const r = await run(["db", "drop"], { env: { DATABASE_URL: url }, stdin: terminal(answer) });
      // It got as far as connecting (to a closed port), so it was not aborted.
      // (to the maintenance database, which is where drop runs).
      assert.match(r.stderr, /Could not connect to app@localhost:1\/postgres/, answer);
    }
  });

  test("reset words the prompt differently", async () => {
    const r = await run(["db", "reset"], { env: { DATABASE_URL: url }, stdin: terminal("n") });
    assert.match(r.stdout, /This will DROP and recreate app_dev on localhost:1\. Continue\? \[y\/N\]/);
  });

  test("without a terminal and without --yes it refuses", async () => {
    const stdin = new PassThrough();
    stdin.end();
    for (const sub of ["drop", "reset"]) {
      const r = await run(["db", sub], { env: { DATABASE_URL: url }, stdin });
      assert.equal(r.code, 1);
      assert.match(r.stderr, /without confirmation: not running in a terminal\. Pass --yes/);
      assert.ok(!r.stderr.includes("Could not connect"));
    }
  });

  test("--yes skips the prompt", async () => {
    const r = await run(["db", "drop", "--yes"], { env: { DATABASE_URL: url } });
    assert.ok(!r.stdout.includes("Continue?"));
    assert.match(r.stderr, /Could not connect/);
  });

  test("the host guard runs before the prompt", async () => {
    const r = await run(["db", "drop"], {
      env: { DATABASE_URL: "postgres://u:p@prod.example.com/app" },
      stdin: terminal("y"),
    });
    assert.equal(r.code, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /Refusing to run `db drop` against prod\.example\.com/);
  });

  test("a system database is refused even with --force --yes", async () => {
    const r = await run(["db", "drop", "--force", "--yes"], {
      env: { DATABASE_URL: "postgres://u:p@prod.example.com/postgres" },
    });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /system database/);
  });
});

describe("init", () => {
  test("creates an empty db/migrations and nothing else", async () => {
    const cwd = await tempDir();
    const r = await run(["init"], { cwd });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "Created db/migrations/\n");
    assert.deepEqual(await readdir(path.join(cwd, "db")), ["migrations"]);
    assert.deepEqual(await readdir(path.join(cwd, "db", "migrations")), []);
    assert.equal((await readdir(cwd)).includes("monarch.json"), false);
  });

  test("--seed and --config add an empty seed.sql and a valid monarch.json", async () => {
    const cwd = await tempDir();
    const r = await run(["init", "--seed", "--config"], { cwd });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "Created db/migrations/\nCreated db/seed.sql\nCreated monarch.json\n");
    assert.equal(await readFile(path.join(cwd, "db", "seed.sql"), "utf8"), "");
    assert.deepEqual(JSON.parse(await readFile(path.join(cwd, "monarch.json"), "utf8")), {});
    // The new config file must not break later commands.
    assert.equal((await run(["new", "x"], { cwd })).code, 0);
  });

  test("never overwrites, and is safe to repeat", async () => {
    const cwd = await tempDir();
    await run(["init", "--seed"], { cwd });
    await writeFile(path.join(cwd, "db", "seed.sql"), "select 1;\n");
    const r = await run(["init", "--seed"], { cwd });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "db/migrations/ already exists, skipping.\ndb/seed.sql already exists, skipping.\n");
    assert.equal(await readFile(path.join(cwd, "db", "seed.sql"), "utf8"), "select 1;\n");
  });

  test("honours --dir", async () => {
    const cwd = await tempDir();
    const r = await run(["init", "--dir", "database", "--seed"], { cwd });
    assert.equal(r.stdout, "Created database/migrations/\nCreated database/seed.sql\n");
  });

  test("--seed is only for init, and --config keeps taking a path elsewhere", async () => {
    assert.equal((await run(["new", "--seed"])).code, 2);
    const r = await run(["init", "extra"]);
    assert.equal(r.code, 2);
    const cwd = await tempDir();
    await writeFile(path.join(cwd, "other.json"), JSON.stringify({ dir: "custom" }));
    assert.match((await run(["new", "--config", "other.json"], { cwd })).stdout, /^Created custom\/migrations\//);
  });
});
