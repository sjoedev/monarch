import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { NAME, NO_TRANSACTION_DIRECTIVE } from "./constants.ts";
import { hasErrnoCode, MonarchError } from "./errors.ts";

const FILENAME = /^(\d{14})(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?\.sql$/;

export interface MigrationName {
  /** 14-digit UTC timestamp. */
  id: string;
  /** Slug, or "" when unnamed. */
  name: string;
  /** Filename without `.sql`. */
  stem: string;
}

export interface MigrationFile extends MigrationName {
  /** Absolute path. */
  path: string;
  /** Normalized contents. */
  text: string;
  /** SHA-256 hex of `text`. */
  checksum: string;
  noTransaction: boolean;
}

/** Several problems with the files in the migrations directory, reported together. */
export class FileErrors extends MonarchError {
  readonly errors: readonly MonarchError[];

  constructor(errors: readonly [MonarchError, ...MonarchError[]]) {
    super(errors[0].code, errors.map((e) => e.message).join("\n"));
    this.errors = errors;
  }
}

/**
 * Normalizes file contents before hashing or running: strips a leading BOM and
 * converts CRLF and lone CR to LF.
 */
export function normalize(text: string): string {
  return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
}

export function checksum(normalizedText: string): string {
  return createHash("sha256").update(normalizedText, "utf8").digest("hex");
}

/** Reads a file as UTF-8 and normalizes it. */
export async function readNormalized(file: string): Promise<string> {
  return normalize(await readFile(file, "utf8"));
}

/**
 * Turns a free-form name into a slug. Returns "" for an empty or missing name
 * (an unnamed migration). Throws a usage error when a non-empty name has no
 * usable characters.
 */
export function slugify(input: string | undefined): string {
  if (input === undefined || input === "") return "";
  const slug = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") {
    throw new MonarchError(
      "USAGE",
      `The name ${JSON.stringify(input)} has no letters or digits to build a filename from.`,
    );
  }
  return slug;
}

export function parseFilename(filename: string): MigrationName | null {
  const match = FILENAME.exec(filename);
  if (!match) return null;
  return { id: match[1] as string, name: match[2] ?? "", stem: filename.slice(0, -".sql".length) };
}

/**
 * True when the leading comment block holds the exact no-transaction line.
 * Scanning stops at the first line that is neither blank nor a `--` comment.
 * @param text normalized contents
 */
export function hasNoTransactionDirective(text: string): boolean {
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
 * @returns the migrations in ID order
 */
export async function discoverMigrations(migrationsDir: string): Promise<MigrationFile[]> {
  let entries: string[];
  try {
    entries = await readdir(migrationsDir);
  } catch (err) {
    if (hasErrnoCode(err, "ENOENT") || hasErrnoCode(err, "ENOTDIR")) {
      throw new MonarchError(
        "MIGRATION_DIR_MISSING",
        `Migrations directory not found: ${migrationsDir}. Run \`${NAME} new\` to create it.`,
      );
    }
    throw err;
  }

  const problems: MonarchError[] = [];
  const seen = new Map<string, string>(); // id -> filename
  const migrations: MigrationFile[] = [];

  for (const filename of entries.sort()) {
    if (!filename.endsWith(".sql")) continue;
    const file = path.join(migrationsDir, filename);
    if ((await stat(file)).isDirectory()) continue;

    const parsed = parseFilename(filename);
    if (!parsed) {
      problems.push(
        new MonarchError(
          "BAD_FILENAME",
          `Bad migration filename: ${filename}. Expected <14-digit UTC timestamp>[-<lowercase-slug>].sql, ` +
            "such as 20261125143000-add-users.sql.",
        ),
      );
      continue;
    }
    const duplicateOf = seen.get(parsed.id);
    if (duplicateOf !== undefined) {
      problems.push(
        new MonarchError("DUPLICATE_ID", `Duplicate migration ID ${parsed.id}: ${duplicateOf} and ${filename}.`),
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

  const [first, ...rest] = problems;
  if (first) throw rest.length === 0 ? first : new FileErrors([first, ...rest]);
  return migrations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** `YYYYMMDDHHMMSS` in UTC. */
export function formatId(date: Date): string {
  return date.toISOString().slice(0, 19).replace(/[-T:]/g, "");
}

function parseId(id: string): Date {
  const part = (start: number, end: number) => Number(id.slice(start, end));
  return new Date(Date.UTC(part(0, 4), part(4, 6) - 1, part(6, 8), part(8, 10), part(10, 12), part(12, 14)));
}

/**
 * IDs already taken in a directory, going by filename prefix only so that
 * files with otherwise bad names still reserve their ID.
 */
async function takenIds(migrationsDir: string): Promise<Set<string>> {
  try {
    const names = await readdir(migrationsDir);
    return new Set(names.flatMap((n) => /^(\d{14})/.exec(n)?.[1] ?? []));
  } catch (err) {
    if (hasErrnoCode(err, "ENOENT")) return new Set();
    throw err;
  }
}

/**
 * @param name slug, or "" for an unnamed file
 */
export function migrationTemplate(id: string, name: string): string {
  return [`-- ${name ? `${id}-${name}` : id}`, "", ""].join("\n");
}

export interface CreateMigrationOptions {
  name?: string;
  now?: Date;
}

/** Creates a new migration file, never overwriting an existing one. */
export async function createMigrationFile(
  migrationsDir: string,
  { name, now = new Date() }: CreateMigrationOptions = {},
): Promise<MigrationName & { path: string }> {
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
        if (!hasErrnoCode(err, "EEXIST")) throw err;
      }
    }
    when = new Date(parseId(formatId(when)).getTime() + 1000);
  }
}

export interface ScaffoldOptions {
  migrationsDir: string;
  /** Create this empty seed file too. */
  seedFile?: string;
  /** Create this config file too, holding `{}`. */
  configFile?: string;
}

/** A path scaffolded by {@link scaffold}, and whether this call created it. */
export interface Scaffolded {
  path: string;
  created: boolean;
}

/** Creates the migrations directory and any requested files. Never overwrites. */
export async function scaffold({ migrationsDir, seedFile, configFile }: ScaffoldOptions): Promise<Scaffolded[]> {
  const results: Scaffolded[] = [];
  const existed = await stat(migrationsDir).then(
    (s) => s.isDirectory(),
    () => false,
  );
  await mkdir(migrationsDir, { recursive: true });
  results.push({ path: migrationsDir, created: !existed });

  for (const [file, contents] of [
    [seedFile, ""],
    // An empty file is not valid JSON, so every later command would reject it.
    [configFile, "{}\n"],
  ] as const) {
    if (!file) continue;
    await mkdir(path.dirname(file), { recursive: true });
    try {
      await writeFile(file, contents, { flag: "wx" });
      results.push({ path: file, created: true });
    } catch (err) {
      if (!hasErrnoCode(err, "EEXIST")) throw err;
      results.push({ path: file, created: false });
    }
  }
  return results;
}
