import { displayPath, type Config } from "./config.ts";
import { createMigrationFile, type CreateMigrationOptions, type MigrationName } from "./files.ts";

export { loadConfig } from "./config.ts";
export { ping } from "./db.ts";
export { status, up, HistoryError, MigrationFailedError } from "./migrate.ts";
export { createDatabase, dropDatabase, seed, reset } from "./admin.ts";
export { MonarchError } from "./errors.ts";

export type { Config, ConnectionInfo, LoadConfigOptions, Settings, TableName } from "./config.ts";
export type { PingResult } from "./db.ts";
export type { AdminOptions, ResetEvent, ResetOptions, ResetResult } from "./admin.ts";
export type { ErrorCode } from "./errors.ts";
export type { MigrationName } from "./files.ts";
export type { MigrationStatus, Problem, Status, UpEvent, UpOptions, UpResult } from "./migrate.ts";

export interface NewMigration extends MigrationName {
  /** Absolute path. */
  path: string;
  /** Path relative to the project root, with forward slashes. */
  relativePath: string;
}

/** Creates a new migration file. Needs no database connection. */
export async function newMigration(config: Config, options: CreateMigrationOptions = {}): Promise<NewMigration> {
  const created = await createMigrationFile(config.migrationsDir, options);
  return { ...created, relativePath: displayPath(config, created.path) };
}
