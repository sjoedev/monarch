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
} from "./constants.js";
import { AcmeError } from "./errors.js";

/**
 * @typedef {object} TableName
 * @property {string|null} schema
 * @property {string} name
 * @property {string} display  `schema.name`, unquoted, as the user wrote it
 */

/**
 * @typedef {object} Config
 * @property {string} root            project root (the working directory)
 * @property {string|null} configFile absolute path of the config file read
 * @property {string} dir             absolute base folder
 * @property {string} migrationsDir   absolute `<dir>/migrations`
 * @property {string} seedFile        absolute `<dir>/seed.sql`
 * @property {TableName} table
 * @property {string} envFile         absolute dotenv path
 * @property {string} urlEnv          name of the variable holding the URL
 * @property {string[]} allowedHosts
 * @property {string|undefined} lockTimeout
 * @property {string|undefined} connectionString  undefined when not set; see `requireConnectionString`
 */

const SETTING_KEYS = ["dir", "table", "envFile", "urlEnv", "allowedHosts", "lockTimeout"];
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parses `name` or `schema.name`. Each part must be a plain identifier.
 * @param {string} value
 * @returns {TableName}
 */
export function parseTableName(value) {
  const parts = typeof value === "string" ? value.split(".") : [];
  if (parts.length > 2 || !parts.every((p) => IDENTIFIER.test(p))) {
    throw new AcmeError(
      "CONFIG_INVALID",
      `Invalid table name ${JSON.stringify(value)}: use "name" or "schema.name", ` +
        "each part starting with a letter or underscore and containing only letters, digits and underscores.",
    );
  }
  const [schema, name] = parts.length === 2 ? parts : [null, parts[0]];
  return { schema, name, display: value };
}

/**
 * Checks the shape of a settings object (from `acme.json` or from overrides).
 * @param {unknown} settings
 * @param {string} source how to refer to it in error messages
 * @returns {Record<string, any>}
 */
function validateSettings(settings, source) {
  const fail = (msg) => new AcmeError("CONFIG_INVALID", `${source}: ${msg}`);
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
    throw fail("expected a JSON object.");
  }
  for (const key of Object.keys(settings)) {
    if (!SETTING_KEYS.includes(key)) {
      throw fail(`unknown key ${JSON.stringify(key)} (known keys: ${SETTING_KEYS.join(", ")}).`);
    }
  }
  for (const key of ["dir", "table", "envFile", "urlEnv", "lockTimeout"]) {
    const v = settings[key];
    if (v === undefined) continue;
    if (typeof v !== "string" || v === "") throw fail(`"${key}" must be a non-empty string.`);
  }
  if (settings.allowedHosts !== undefined) {
    const hosts = settings.allowedHosts;
    if (!Array.isArray(hosts) || !hosts.every((h) => typeof h === "string")) {
      throw fail('"allowedHosts" must be an array of strings.');
    }
  }
  if (settings.table !== undefined) {
    try {
      parseTableName(settings.table);
    } catch (err) {
      throw fail(err.message);
    }
  }
  return settings;
}

/** @param {string} file */
async function readConfigFile(file, { explicit }) {
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" && !explicit) return null;
    if (err.code === "ENOENT") {
      throw new AcmeError("CONFIG_INVALID", `Config file not found: ${file}`);
    }
    throw new AcmeError("CONFIG_INVALID", `Could not read ${file}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^﻿/, ""));
  } catch (err) {
    throw new AcmeError("CONFIG_INVALID", `${file} is not valid JSON: ${err.message}`);
  }
  return validateSettings(parsed, file);
}

/**
 * Looks up the connection string: the real environment first, then the dotenv
 * file. Nothing is written to `process.env`.
 * @param {{ urlEnv: string, envFile: string, env: NodeJS.ProcessEnv }} opts
 * @returns {Promise<string|undefined>}
 */
export async function resolveConnectionString({ urlEnv, envFile, env }) {
  if (env[urlEnv]) return env[urlEnv];
  let content;
  try {
    content = await readFile(envFile, "utf8");
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "EISDIR") return undefined;
    throw new AcmeError("CONFIG_INVALID", `Could not read ${envFile}: ${err.message}`);
  }
  const value = parseEnv(content.replace(/^﻿/, ""))[urlEnv];
  return value ? value : undefined;
}

/**
 * Loads `acme.json`, merges overrides (CLI flags) over it and the defaults,
 * and resolves paths and the connection string.
 *
 * A missing connection string is not an error here, so commands that never
 * touch the database (`new`) work without one; use `requireConnectionString`.
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {Partial<Record<"dir"|"table"|"envFile"|"urlEnv"|"allowedHosts"|"lockTimeout", any>>} [opts.overrides]
 *   Highest precedence. Relative paths resolve against `cwd`.
 * @param {string} [opts.configPath] config file to read instead of `./acme.json`
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {Promise<Readonly<Config>>}
 */
export async function loadConfig({
  cwd = process.cwd(),
  overrides = {},
  configPath,
  env = process.env,
} = {}) {
  const root = path.resolve(cwd);
  const explicit = configPath !== undefined;
  const configFile = path.resolve(root, configPath ?? CONFIG_FILE);
  const fromFile = await readConfigFile(configFile, { explicit });
  const fromOverrides = validateSettings(
    Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
    "options",
  );

  const fileBase = path.dirname(configFile);
  /** Picks a setting, with the base directory its relative paths resolve against. */
  const pick = (key, fallback) => {
    if (fromOverrides[key] !== undefined) return { value: fromOverrides[key], base: root };
    if (fromFile?.[key] !== undefined) return { value: fromFile[key], base: fileBase };
    return { value: fallback, base: root };
  };

  const dirSetting = pick("dir", DEFAULT_DIR);
  const dir = path.resolve(dirSetting.base, dirSetting.value);
  const envFileSetting = pick("envFile", DEFAULT_ENV_FILE);
  const envFile = path.resolve(envFileSetting.base, envFileSetting.value);
  const urlEnv = pick("urlEnv", DEFAULT_URL_ENV).value;

  const connectionString = await resolveConnectionString({ urlEnv, envFile, env });

  return Object.freeze({
    root,
    configFile: fromFile ? configFile : null,
    dir,
    migrationsDir: path.join(dir, "migrations"),
    seedFile: path.join(dir, "seed.sql"),
    table: Object.freeze(parseTableName(pick("table", DEFAULT_TABLE).value)),
    envFile,
    urlEnv,
    allowedHosts: Object.freeze([...pick("allowedHosts", DEFAULT_ALLOWED_HOSTS).value]),
    lockTimeout: pick("lockTimeout", undefined).value,
    connectionString,
  });
}

/**
 * @param {Config} config
 * @returns {string}
 */
export function requireConnectionString(config) {
  if (config.connectionString) return config.connectionString;
  throw new AcmeError(
    "URL_MISSING",
    `${config.urlEnv} is not set (checked the environment and ${displayPath(config, config.envFile)}).`,
  );
}

/**
 * Path as shown to the user: relative to the project root, with forward slashes.
 * @param {Config} config
 * @param {string} file
 */
export function displayPath(config, file) {
  return path.relative(config.root, file).split(path.sep).join("/") || ".";
}

/**
 * @param {string} connectionString
 * @returns {URL}
 */
function parseUrl(connectionString) {
  try {
    return new URL(connectionString);
  } catch {
    // Never echo the string: it may hold a password.
    throw new AcmeError("URL_INVALID", "The connection string is not a valid URL.");
  }
}

/**
 * The parts of a connection string that are safe to show.
 * @param {string} connectionString
 * @returns {{ user: string, host: string, port: string, database: string, target: string }}
 */
export function describeConnection(connectionString) {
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
 * @param {string|URL} connectionString
 */
export function hostFromUrl(connectionString) {
  const url = typeof connectionString === "string" ? parseUrl(connectionString) : connectionString;
  const fromQuery = url.searchParams.get("host");
  const raw = fromQuery ?? url.hostname;
  return raw.replace(/^\[(.*)\]$/, "$1").toLowerCase();
}

/**
 * Same string with the database path replaced, used to reach the maintenance
 * database.
 * @param {string} connectionString
 * @param {string} database
 */
export function withDatabase(connectionString, database) {
  const url = parseUrl(connectionString);
  url.pathname = `/${encodeURIComponent(database)}`;
  return url.toString();
}

/**
 * Removes anything from `text` that would reveal the password in
 * `connectionString`: the URL itself and the `:password@` and `password=`
 * forms. The bare password is not replaced everywhere, because a password
 * such as "postgres" would also mangle the user and database names.
 * @param {string} text
 * @param {string|undefined} connectionString
 */
export function scrub(text, connectionString) {
  if (!connectionString) return text;
  let out = text.split(connectionString).join(redactUrl(connectionString));
  try {
    const url = new URL(connectionString);
    const passwords = [url.password, url.searchParams.get("password")].filter(Boolean);
    for (const pw of passwords) {
      let decoded = pw;
      try {
        decoded = decodeURIComponent(pw);
      } catch {
        // not percent-encoded
      }
      for (const form of new Set([pw, decoded])) {
        out = out
          .split(`:${form}@`)
          .join(":***@")
          .split(`password=${form}`)
          .join("password=***");
      }
    }
  } catch {
    // unparseable: nothing more to extract
  }
  return out;
}

function redactUrl(connectionString) {
  try {
    return describeConnection(connectionString).target;
  } catch {
    return "<connection string>";
  }
}
