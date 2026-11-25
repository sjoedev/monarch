import pg from "pg";

/**
 * An expected failure. `code` is a stable string such as `CONFIG_INVALID`,
 * `URL_MISSING`, `BAD_FILENAME`, `DRIFT` or `HOST_NOT_ALLOWED`. The code
 * `USAGE` marks a mistake in how the tool was called (CLI exit code 2).
 */
export class AcmeError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [props] extra fields copied onto the error
   */
  constructor(code, message, props = {}) {
    super(message);
    this.name = "AcmeError";
    this.code = code;
    Object.assign(this, props);
  }
}

/**
 * Converts the 1-based character offset Postgres reports into a line and
 * column (both 1-based). Postgres counts characters, not UTF-16 units, so
 * astral characters are counted once.
 * @param {string} text exactly the string that was sent to the server
 * @param {number} position
 * @returns {{ line: number, column: number }}
 */
export function positionToLineColumn(text, position) {
  const before = [...text].slice(0, Math.max(0, position - 1)).join("");
  const lines = before.split("\n");
  return {
    line: lines.length,
    column: [...lines[lines.length - 1]].length + 1,
  };
}

/** @param {unknown} err */
export function isDatabaseError(err) {
  return err instanceof pg.DatabaseError;
}

/**
 * Best human-readable text for an error thrown while talking to Postgres.
 * Connection failures can carry an empty message (an AggregateError when
 * `localhost` resolves to several addresses).
 * @param {any} err
 */
export function describeError(err) {
  if (err?.message) return err.message;
  const nested = Array.isArray(err?.errors)
    ? err.errors.map((e) => e?.message || e?.code).filter(Boolean)
    : [];
  if (nested.length > 0) return [...new Set(nested)].join("; ");
  return err?.code ? String(err.code) : String(err);
}

/**
 * Formats a Postgres error for display. When the error has a `position`, the
 * location in `file` and the offending line with a caret are included.
 * @param {any} err an error thrown by `pg`
 * @param {{ text?: string, file?: string }} [source] the SQL that was sent and
 *   the path to show for it
 * @returns {string} the message, without the leading `error: `
 */
export function formatSqlError(err, source = {}) {
  const { text, file } = source;
  const out = [`${err.message}${err.code ? ` [${err.code}]` : ""}`];

  const position = Number.parseInt(err.position, 10);
  if (text !== undefined && file && position > 0) {
    const { line, column } = positionToLineColumn(text, position);
    const sourceLine = text.split("\n")[line - 1] ?? "";
    const gutter = String(line);
    // Keep tabs in the caret padding so the caret lines up in a terminal.
    const pad = [...sourceLine]
      .slice(0, column - 1)
      .map((ch) => (ch === "\t" ? "\t" : " "))
      .join("");
    out.push(
      `  at ${file}:${line}:${column}`,
      "",
      `  ${gutter} | ${sourceLine}`,
      `  ${" ".repeat(gutter.length)} | ${pad}^`,
    );
  }

  if (err.detail) out.push(`detail: ${err.detail}`);
  if (err.hint) out.push(`hint: ${err.hint}`);
  if (err.internalQuery) {
    const where = err.internalPosition ? ` (position ${err.internalPosition})` : "";
    out.push(`context: ${err.internalQuery}${where}`);
  }
  return out.join("\n");
}
