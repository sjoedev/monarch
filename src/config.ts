import { readFile } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import {
  CONFIG_FILE,
  DEFAULT_ALLOWED_HOSTS,
  DEFAULT_DIR,
  DEFAULT_ENV_FILE,
  DEFAULT_TABLE,
  DEFAULT_URL_ENV,
} from "./constants.ts";
import { MonarchError, hasErrnoCode } from "./errors.ts";

export interface TableName {
  readonly schema: string | null;
  readonly name: string;
  /** `schema.name`, unquoted, as the user wrote it. */
  readonly display: string;
}

/** The settings that can appear in `monarch.json` or be passed as overrides. */
export interface Settings {
  dir?: string;
  table?: string;
  envFile?: string;
  urlEnv?: string;
  allowedHosts?: readonly string[];
  lockTimeout?: string;
}

/** A fully resolved configuration. */
export interface Config {
  /** Project root (the working directory). */
  readonly root: string;
  /** Absolute path of the config file that was read, if any. */
  readonly configFile: string | null;
  /** Absolute base folder. */
  readonly dir: string;
  /** Absolute `<dir>/migrations`. */
  readonly migrationsDir: string;
  /** Absolute `<dir>/seed.sql`. */
  readonly seedFile: string;
  readonly table: TableName;
  /** Absolute dotenv path. */
  readonly envFile: string;
  /** Name of the variable holding the connection string. */
  readonly urlEnv: string;
  readonly allowedHosts: readonly string[];
  readonly lockTimeout: string | undefined;
  /** Undefined when not set; see `requireConnectionString`. */
  readonly connectionString: string | undefined;
}

export interface LoadConfigOptions {
  cwd?: string;
  /** Highest precedence. Relative paths resolve against `cwd`. */
  overrides?: Settings;
  /** A config file to read instead of `./monarch.json`. */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

/** What is safe to show about a connection string. */
export interface ConnectionInfo {
  user: string;
  host: string;
  port: string;
  database: string;
  /** `user@host:port/database`. */
  target: string;
}

const STRING_KEYS = ["dir", "table", "envFile", "urlEnv", "lockTimeout"] as const;
const SETTING_KEYS: readonly string[] = [...STRING_KEYS, "allowedHosts"];
const TABLE_NAME = /^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)$/;

/** Parses `name` or `schema.name`. Each part must be a plain identifier. */
export function parseTableName(value: string): TableName {
  const match = TABLE_NAME.exec(value);
  if (!match) {
    throw new MonarchError(
      "CONFIG_INVALID",
      `Invalid table name ${JSON.stringify(value)}: use "name" or "schema.name", ` +
        "each part starting with a letter or underscore and containing only letters, digits and underscores.",
    );
  }
  return { schema: match[1] ?? null, name: match[2] as string, display: value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Checks the shape of a settings object (from `monarch.json` or from overrides).
 * @param source how to refer to it in error messages
 */
function validateSettings(value: unknown, source: string): Settings {
  const fail = (msg: string) => new MonarchError("CONFIG_INVALID", `${source}: ${msg}`);
  if (!isRecord(value)) throw fail("expected a JSON object.");

  for (const key of Object.keys(value)) {
    if (!SETTING_KEYS.includes(key)) {
      throw fail(`unknown key ${JSON.stringify(key)} (known keys: ${SETTING_KEYS.join(", ")}).`);
    }
  }

  const settings: Settings = {};
  for (const key of STRING_KEYS) {
    const v = value[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v === "") throw fail(`"${key}" must be a non-empty string.`);
    settings[key] = v;
  }

  const hosts = value.allowedHosts;
  if (hosts !== undefined) {
    if (!Array.isArray(hosts) || !hosts.every((h): h is string => typeof h === "string")) {
      throw fail('"allowedHosts" must be an array of strings.');
    }
    settings.allowedHosts = hosts;
  }

  if (settings.table !== undefined) {
    try {
      parseTableName(settings.table);
    } catch (err) {
      throw fail(err instanceof Error ? err.message : String(err));
    }
  }
  return settings;
}

async function readConfigFile(file: string, { explicit }: { explicit: boolean }): Promise<Settings | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (hasErrnoCode(err, "ENOENT")) {
      if (!explicit) return null;
      throw new MonarchError("CONFIG_INVALID", `Config file not found: ${file}`);
    }
    throw new MonarchError("CONFIG_INVALID", `Could not read ${file}: ${errorMessage(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (err) {
    throw new MonarchError("CONFIG_INVALID", `${file} is not valid JSON: ${errorMessage(err)}`);
  }
  return validateSettings(parsed, file);
}

const stripBom = (text: string) => text.replace(/^﻿/, "");
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Looks up the connection string: the real environment first, then the dotenv
 * file. Nothing is written to `process.env`.
 */
export async function resolveConnectionString({
  urlEnv,
  envFile,
  env,
}: {
  urlEnv: string;
  envFile: string;
  env: NodeJS.ProcessEnv;
}): Promise<string | undefined> {
  const fromEnv = env[urlEnv];
  if (fromEnv) return fromEnv;
  let content: string;
  try {
    content = await readFile(envFile, "utf8");
  } catch (err) {
    if (hasErrnoCode(err, "ENOENT") || hasErrnoCode(err, "EISDIR")) return undefined;
    throw new MonarchError("CONFIG_INVALID", `Could not read ${envFile}: ${errorMessage(err)}`);
  }
  return parseEnv(stripBom(content))[urlEnv] || undefined;
}

/**
 * Loads `monarch.json`, merges overrides (CLI flags) over it and the defaults,
 * and resolves paths and the connection string.
 *
 * A missing connection string is not an error here, so commands that never
 * touch the database (`new`) work without one; use `requireConnectionString`.
 */
export async function loadConfig({
  cwd = process.cwd(),
  overrides = {},
  configPath,
  env = process.env,
}: LoadConfigOptions = {}): Promise<Config> {
  const root = path.resolve(cwd);
  const configFile = path.resolve(root, configPath ?? CONFIG_FILE);
  const fromFile = await readConfigFile(configFile, { explicit: configPath !== undefined });
  const fromOverrides = validateSettings(
    Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
    "options",
  );

  /** A path setting: flags resolve against the cwd, the config file against its own directory. */
  const pathSetting = (key: "dir" | "envFile", fallback: string): string => {
    const flag = fromOverrides[key];
    if (flag !== undefined) return path.resolve(root, flag);
    const configured = fromFile?.[key];
    if (configured !== undefined) return path.resolve(path.dirname(configFile), configured);
    return path.resolve(root, fallback);
  };
  const dir = pathSetting("dir", DEFAULT_DIR);
  const envFile = pathSetting("envFile", DEFAULT_ENV_FILE);
  const urlEnv = fromOverrides.urlEnv ?? fromFile?.urlEnv ?? DEFAULT_URL_ENV;

  return Object.freeze({
    root,
    configFile: fromFile ? configFile : null,
    dir,
    migrationsDir: path.join(dir, "migrations"),
    seedFile: path.join(dir, "seed.sql"),
    table: Object.freeze(parseTableName(fromOverrides.table ?? fromFile?.table ?? DEFAULT_TABLE)),
    envFile,
    urlEnv,
    allowedHosts: Object.freeze([...(fromOverrides.allowedHosts ?? fromFile?.allowedHosts ?? DEFAULT_ALLOWED_HOSTS)]),
    lockTimeout: fromOverrides.lockTimeout ?? fromFile?.lockTimeout,
    connectionString: await resolveConnectionString({ urlEnv, envFile, env }),
  });
}

export function requireConnectionString(config: Config): string {
  if (config.connectionString) return config.connectionString;
  throw new MonarchError(
    "URL_MISSING",
    `${config.urlEnv} is not set (checked the environment and ${displayPath(config, config.envFile)}).`,
  );
}

/** Path as shown to the user: relative to the project root, with forward slashes. */
export function displayPath(config: Config, file: string): string {
  return path.relative(config.root, file).split(path.sep).join("/") || ".";
}

function parseUrl(connectionString: string): URL {
  try {
    return new URL(connectionString);
  } catch {
    // Never echo the string: it may hold a password.
    throw new MonarchError("URL_INVALID", "The connection string is not a valid URL.");
  }
}

/** The parts of a connection string that are safe to show. */
export function describeConnection(connectionString: string): ConnectionInfo {
  const url = parseUrl(connectionString);
  const user = decodeURIComponent(url.username);
  const host = hostFromUrl(url);
  const port = url.port || "5432";
  const database = decodeURIComponent(url.pathname.replace(/^\//, "")) || user;
  return {
    user,
    host,
    port,
    database,
    target: `${user ? `${user}@` : ""}${host}:${port}/${database}`,
  };
}

/**
 * The host a connection will reach: `?host=` if present, else the URL's
 * hostname, lowercased, without IPv6 brackets. Empty or `/`-prefixed means a
 * Unix socket.
 */
export function hostFromUrl(connectionString: string | URL): string {
  const url = typeof connectionString === "string" ? parseUrl(connectionString) : connectionString;
  const raw = url.searchParams.get("host") ?? url.hostname;
  return raw.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

/** Same string with the database path replaced, used to reach the maintenance database. */
export function withDatabase(connectionString: string, database: string): string {
  const url = parseUrl(connectionString);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

/**
 * Removes anything from `text` that would reveal the password in
 * `connectionString`: the URL itself and the `:password@` and `password=`
 * forms. The bare password is not replaced everywhere, because a password
 * such as "postgres" would also mangle the user and database names.
 */
export function scrub(text: string, connectionString: string | undefined): string {
  if (!connectionString) return text;
  let out = text.split(connectionString).join(redactUrl(connectionString));
  try {
    const url = new URL(connectionString);
    const passwords = [url.password, url.searchParams.get("password")].filter(Boolean) as string[];
    for (const pw of passwords) {
      let decoded = pw;
      try {
        decoded = decodeURIComponent(pw);
      } catch {
        // not percent-encoded
      }
      for (const form of new Set([pw, decoded])) {
        out = out.split(`:${form}@`).join(":***@").split(`password=${form}`).join("password=***");
      }
    }
  } catch {
    // unparseable: nothing more to extract
  }
  return out;
}

function redactUrl(connectionString: string): string {
  try {
    return describeConnection(connectionString).target;
  } catch {
    return "<connection string>";
  }
}
