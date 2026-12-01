# Project notes for Claude

Monarch: a forward-only SQL migration CLI for Node.js projects on Postgres. TypeScript, ESM, Node >= 22, pnpm.

## Commands
- Install: `pnpm install --frozen-lockfile`
- Test (full suite): `pnpm test` (builds `dist/` first, then runs `node --test`)
- One test file: `node --test test/<name>.test.ts` (`test/cli.test.ts` runs the built CLI, so run `pnpm build` first)
- Type-check: `pnpm typecheck`
- Format: `pnpm fmt` (Prettier, `src/` only)

Integration tests need Postgres. They run when `MONARCH_TEST_DATABASE_URL` is set and are skipped otherwise. In CI it is set.

## Layout
- `src/` library and CLI. `index.ts` is the public API; `cli.ts` the command-line layer; `bin.ts` the entry point.
- `src/constants.ts` holds everything tied to the tool's name. Use it instead of hard-coding `monarch`.
- `test/` uses `node:test` with `node:assert/strict`, one `<module>.test.ts` per source module. `helpers.ts` has the Postgres sandbox and the CLI runner.
- `dist/` is build output. Never edit it.

## Conventions
- Expected failures throw `MonarchError` with an `ErrorCode` from `src/errors.ts`. Add a new code there instead of throwing a plain `Error`.
- Import local files with the `.ts` extension. Use only erasable TypeScript syntax: no enums, namespaces or parameter properties.
- Strict tsconfig: `noUncheckedIndexedAccess` and `noUnused*` are on.
- Prettier, print width 120.
