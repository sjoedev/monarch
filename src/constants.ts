// Everything tied to the working name "acme" lives here, so renaming the
// package is a change to this file (plus package.json and the README).

export const NAME = "acme";
export const CONFIG_FILE = "acme.json";
export const DEFAULT_TABLE = "acme_migrations";
export const DEFAULT_DIR = "db";
export const DEFAULT_ENV_FILE = ".env";
export const DEFAULT_URL_ENV = "DATABASE_URL";
export const DEFAULT_ALLOWED_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "::1"];

/** Header line that opts a migration out of its transaction. */
export const NO_TRANSACTION_DIRECTIVE = `-- ${NAME}:no-transaction`;

/** Prefix of the advisory lock key: `${LOCK_PREFIX}<qualified table>`. */
export const LOCK_PREFIX = `${NAME}:`;

export const DEBUG_ENV = `${NAME.toUpperCase()}_DEBUG`;
export const TEST_URL_ENV = `${NAME.toUpperCase()}_TEST_DATABASE_URL`;

/** Databases the dev commands never drop, even with --force. */
export const PROTECTED_DATABASES: readonly string[] = ["postgres", "template0", "template1"];
