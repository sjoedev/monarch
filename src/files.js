import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { NO_TRANSACTION_DIRECTIVE } from "./constants.js";
import { AcmeError } from "./errors.js";

const FILENAME = /^(\d{14})(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?\.sql$/;

/**
 * @typedef {object} MigrationFile
 * @property {string} id            14-digit UTC timestamp
 * @property {string} name          slug, or "" when unnamed
 * @property {string} stem          filename without `.sql`
 * @property {string} path          absolute path
 * @property {string} text          normalized contents
 * @property {string} checksum      sha256 hex of `text`
 * @property {boolean} noTransaction
 */

/**
 * Normalizes file contents before hashing or running: strips a leading BOM and
 * converts CRLF and lone CR to LF.
 * @param {string} text
 */
export function normalize(text) {
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

/** @param {string} normalizedText */
export function checksum(normalizedText) {
  return createHash("sha256").update(normalizedText, "utf8").digest("hex");
}

/**
 * Reads a file as UTF-8 and normalizes it.
 * @param {string} file
 */
export async function readNormalized(file) {
  return normalize(await readFile(file, "utf8"));
}

/**
 * Turns a free-form name into a slug. Returns "" for an empty or missing name
 * (an unnamed migration). Throws a usage error when a non-empty name has no
 * usable characters.
 * @param {string|undefined} input
 */
export function slugify(input) {
  if (input === undefined || input === "") return "";
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") {
    throw new AcmeError(
      "USAGE",
      `The name ${JSON.stringify(input)} has no letters or digits to build a filename from.`,
    );
  }
  return slug;
}

/**
 * @param {string} filename
 * @returns {{ id: string, name: string, stem: string } | null}
 */
export function parseFilename(filename) {
  const match = FILENAME.exec(filename);
  if (!match) return null;
  return { id: match[1], name: match[2] ?? "", stem: filename.slice(0, -".sql".length) };
}

/**
 * True when the leading comment block holds the exact no-transaction line.
 * Scanning stops at the first line that is neither blank nor a `--` comment.
 * @param {string} text normalized contents
 */
export function hasNoTransactionDirective(text) {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "") continue;
    if (!line.startsWith("--")) return false;
    if (line === NO_TRANSACTION_DIRECTIVE) return true;
  }
  return false;
}

/**
 * Finds, reads and validates every migration. All file problems are collected
 * and thrown together, so the user can fix them in one pass.
 * @param {string} migrationsDir
 * @returns {Promise<MigrationFile[]>} in ID order
 */
export async function discoverMigrations(migrationsDir) {
  let entries;
  try {
    entries = await readdir(migrationsDir);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      throw new AcmeError(
        "MIGRATION_DIR_MISSING",
        `Migrations directory not found: ${migrationsDir}. Run \`acme new\` to create it.`,
      );
    }
    throw err;
  }

  /** @type {AcmeError[]} */
  const problems = [];
  /** @type {Map<string, string>} id -> filename */
  const seen = new Map();
  /** @type {MigrationFile[]} */
  const migrations = [];

  for (const filename of entries.sort()) {
    if (!filename.endsWith(".sql")) continue;
    const file = path.join(migrationsDir, filename);
    if ((await stat(file)).isDirectory()) continue;

    const parsed = parseFilename(filename);
    if (!parsed) {
      problems.push(
        new AcmeError(
          "BAD_FILENAME",
          `Bad migration filename: ${filename}. Expected <14-digit UTC timestamp>[-<lowercase-slug>].sql, ` +
            "such as 20261125143000-add-users.sql.",
        ),
      );
      continue;
    }
    if (seen.has(parsed.id)) {
      problems.push(
        new AcmeError(
          "DUPLICATE_ID",
          `Duplicate migration ID ${parsed.id}: ${seen.get(parsed.id)} and ${filename}.`,
        ),
      );
      continue;
    }
    seen.set(parsed.id, filename);

    const text = await readNormalized(file);
    migrations.push({
      ...parsed,
      path: file,
      text,
      checksum: checksum(text),
      noTransaction: hasNoTransactionDirective(text),
    });
  }

  if (problems.length === 1) throw problems[0];
  if (problems.length > 1) {
    throw new AcmeError(problems[0].code, problems.map((p) => p.message).join("\n"), {
      errors: problems,
    });
  }
  return migrations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * `YYYYMMDDHHMMSS` in UTC.
 * @param {Date} date
 */
export function formatId(date) {
  return date.toISOString().slice(0, 19).replace(/[-T:]/g, "");
}

/**
 * @param {string} id
 * @returns {Date}
 */
function parseId(id) {
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(id);
  return new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
}

/**
 * IDs already taken in a directory, going by filename prefix only so that
 * files with otherwise bad names still reserve their ID.
 * @param {string} migrationsDir
 * @returns {Promise<Set<string>>}
 */
async function takenIds(migrationsDir) {
  try {
    const names = await readdir(migrationsDir);
    return new Set(names.map((n) => /^(\d{14})/.exec(n)?.[1]).filter(Boolean));
  } catch (err) {
    if (err.code === "ENOENT") return new Set();
    throw err;
  }
}

/**
 * @param {string} id
 * @param {string} name slug, or "" for an unnamed file
 */
export function migrationTemplate(id, name) {
  return [
    `-- ${name ? `${id}-${name}` : id}`,
    "-- Runs in a transaction. To opt out, add a line reading exactly:",
    `--   ${NO_TRANSACTION_DIRECTIVE}`,
    "-- to this header. Opted-out files must contain a single statement.",
    "",
    "",
  ].join("\n");
}

/**
 * Creates a new migration file, never overwriting an existing one.
 * @param {string} migrationsDir
 * @param {{ name?: string, now?: Date }} [opts]
 * @returns {Promise<{ id: string, name: string, stem: string, path: string }>}
 */
export async function createMigrationFile(migrationsDir, { name, now = new Date() } = {}) {
  const slug = slugify(name);
  await mkdir(migrationsDir, { recursive: true });
  const taken = await takenIds(migrationsDir);

  let when = now;
  for (;;) {
    const id = formatId(when);
    if (!taken.has(id)) {
      const stem = slug ? `${id}-${slug}` : id;
      const file = path.join(migrationsDir, `${stem}.sql`);
      try {
        await writeFile(file, migrationTemplate(id, slug), { flag: "wx" });
        return { id, name: slug, stem, path: file };
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
    }
    when = new Date(parseId(formatId(when)).getTime() + 1000);
  }
}
