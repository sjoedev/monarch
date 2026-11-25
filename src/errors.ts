import pg from "pg";

/**
 * Stable identifiers for expected failures. `USAGE` marks a mistake in how the
 * tool was called (CLI exit code 2).
 */
export type ErrorCode =
  | "ABORTED"
  | "BAD_FILENAME"
  | "CONFIG_INVALID"
  | "CONNECTION_FAILED"
  | "DB_EXISTS"
  | "DRIFT"
  | "DUPLICATE_ID"
  | "HOST_NOT_ALLOWED"
  | "MIGRATION_DIR_MISSING"
  | "MIGRATION_FAILED"
  | "NOT_CONFIRMED"
  | "OUT_OF_ORDER"
  | "PROTECTED_DATABASE"
  | "SEED_FAILED"
  | "SEED_MISSING"
  | "URL_INVALID"
  | "URL_MISSING"
  | "USAGE";

/** An expected failure, as opposed to a bug. */
export class MonarchError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "MonarchError";
    this.code = code;
  }
}

/** Whether `err` is a Node system error (such as `ENOENT`) with this code. */
export function hasErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

export function isDatabaseError(err: unknown): err is pg.DatabaseError {
  return err instanceof pg.DatabaseError;
}

/**
 * Converts the 1-based character offset Postgres reports into a line and
 * column (both 1-based). Postgres counts characters, not UTF-16 units, so
 * astral characters are counted once.
 * @param text exactly the string that was sent to the server
 */
export function positionToLineColumn(text: string, position: number): { line: number; column: number } {
  const before = [...text].slice(0, Math.max(0, position - 1)).join("");
  const lines = before.split("\n");
  const last = lines[lines.length - 1] ?? "";
  return { line: lines.length, column: [...last].length + 1 };
}

/**
 * Best human-readable text for an error thrown while talking to Postgres.
 * Connection failures can carry an empty message (an AggregateError when
 * `localhost` resolves to several addresses).
 */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.message) return err.message;
  if ("errors" in err && Array.isArray(err.errors)) {
    const nested = err.errors.map((e: unknown) => (e instanceof Error ? e.message || codeOf(e) : undefined));
    const messages = [...new Set(nested.filter(Boolean))];
    if (messages.length > 0) return messages.join("; ");
  }
  return codeOf(err) ?? String(err);
}

function codeOf(err: Error): string | undefined {
  return "code" in err && typeof err.code === "string" ? err.code : undefined;
}

/** Where a SQL error came from, so its position can be shown. */
export interface SqlSource {
  /** The exact text that was sent to the server. */
  text?: string;
  /** The path to show for it. */
  file?: string;
}

/**
 * Formats a Postgres error for display. When the error has a `position`, the
 * location in `file` and the offending line with a caret are included.
 * @returns the message, without the leading `error: `
 */
export function formatSqlError(err: pg.DatabaseError, { text, file }: SqlSource = {}): string {
  const out = [`${err.message}${err.code ? ` [${err.code}]` : ""}`];

  const position = Number.parseInt(err.position ?? "", 10);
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
