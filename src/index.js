import { displayPath } from "./config.js";
import { createMigrationFile } from "./files.js";

export { loadConfig } from "./config.js";
export { ping } from "./db.js";
export { status, up } from "./migrate.js";
export { createDatabase, dropDatabase, seed, reset } from "./admin.js";
export { AcmeError } from "./errors.js";

/**
 * Creates a new migration file. Needs no database connection.
 * @param {import("./config.js").Config} config
 * @param {{ name?: string, now?: Date }} [opts]
 * @returns {Promise<{ id: string, name: string, stem: string, path: string, relativePath: string }>}
 */
export async function newMigration(config, { name, now } = {}) {
  const created = await createMigrationFile(config.migrationsDir, { name, now });
  return { ...created, relativePath: displayPath(config, created.path) };
}
