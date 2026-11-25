import assert from "node:assert/strict";
import { describe, test } from "node:test";
import pg from "pg";
import { MonarchError, describeError, formatSqlError, positionToLineColumn } from "../src/errors.ts";

function dbError(props: Partial<pg.DatabaseError>): pg.DatabaseError {
  return Object.assign(new pg.DatabaseError(props.message ?? "boom", 0, "error"), props);
}

describe("positionToLineColumn", () => {
  const text = "select 1;\nselect 2;\ncreate index on orders (user_id);";
  test("first character", () => {
    assert.deepEqual(positionToLineColumn(text, 1), { line: 1, column: 1 });
  });
  test("inside line 1", () => {
    assert.deepEqual(positionToLineColumn(text, 8), { line: 1, column: 8 });
  });
  test("start of a later line", () => {
    assert.deepEqual(positionToLineColumn(text, 11), { line: 2, column: 1 });
  });
  test("last line", () => {
    const at = text.indexOf("user_id") + 1;
    assert.deepEqual(positionToLineColumn(text, at), { line: 3, column: 25 });
  });
  test("one past the end lands after the final character", () => {
    assert.deepEqual(positionToLineColumn("ab\ncd", 6), { line: 2, column: 3 });
  });
  test("astral characters count once, like Postgres characters", () => {
    // "select '😀', x": the x is the 13th character
    assert.deepEqual(positionToLineColumn("select '😀', x", 13), { line: 1, column: 13 });
  });
});

describe("formatSqlError", () => {
  const text = "create table orders (id int);\n\ncreate index on orders (user_id);\n";
  test("message, code, location and caret", () => {
    const err = dbError({
      message: 'column "user_id" does not exist',
      code: "42703",
      position: String(text.indexOf("user_id") + 1),
    });
    assert.equal(
      formatSqlError(err, { text, file: "db/migrations/20261125143000-add-index.sql" }),
      [
        'column "user_id" does not exist [42703]',
        "  at db/migrations/20261125143000-add-index.sql:3:25",
        "",
        "  3 | create index on orders (user_id);",
        "    |                         ^",
      ].join("\n"),
    );
  });
  test("the gutter widens with the line number", () => {
    const long = `${"select 1;\n".repeat(11)}oops;`;
    const err = dbError({ message: "syntax error", code: "42601", position: String(long.indexOf("oops") + 1) });
    const lines = formatSqlError(err, { text: long, file: "f.sql" }).split("\n");
    assert.equal(lines.at(-2), "  12 | oops;");
    assert.equal(lines.at(-1), "     | ^");
  });
  test("tabs before the column are kept so the caret lines up", () => {
    const err = dbError({ message: "x", code: "42601", position: "3" });
    const lines = formatSqlError(err, { text: "\t\tfoo", file: "f.sql" }).split("\n");
    assert.equal(lines.at(-1), "    | \t\t^");
  });
  test("detail and hint follow", () => {
    const err = dbError({ message: "dup", code: "23505", detail: "Key (id)=(1) exists.", hint: "Use another." });
    assert.equal(
      formatSqlError(err, { text, file: "f.sql" }),
      "dup [23505]\ndetail: Key (id)=(1) exists.\nhint: Use another.",
    );
  });
  test("no position means no location", () => {
    const out = formatSqlError(dbError({ message: "nope", code: "P0001" }), { text, file: "f.sql" });
    assert.equal(out, "nope [P0001]");
  });
  test("internal query is shown as context", () => {
    const err = dbError({ message: "bad", code: "42703", internalPosition: "8", internalQuery: "select nope from t" });
    assert.match(formatSqlError(err, { text, file: "f.sql" }), /\ncontext: select nope from t \(position 8\)$/);
  });
});

describe("describeError", () => {
  test("uses the message", () => assert.equal(describeError(new Error("x")), "x"));
  test("unwraps an AggregateError with an empty message", () => {
    const e = Object.assign(new Error(""), {
      code: "ECONNREFUSED",
      errors: [new Error("connect ECONNREFUSED ::1:5432"), new Error("connect ECONNREFUSED 127.0.0.1:5432")],
    });
    assert.equal(describeError(e), "connect ECONNREFUSED ::1:5432; connect ECONNREFUSED 127.0.0.1:5432");
  });
  test("falls back to the code", () => {
    assert.equal(describeError(Object.assign(new Error(""), { code: "ETIMEDOUT" })), "ETIMEDOUT");
  });
});

test("MonarchError carries a code and a cause", () => {
  const cause = new Error("underlying");
  const e = new MonarchError("DRIFT", "msg", { cause });
  assert.equal(e.code, "DRIFT");
  assert.equal(e.cause, cause);
  assert.equal(e.name, "MonarchError");
  assert.ok(e instanceof Error);
});
