# Project notes for Claude

Monarch: a forward-only SQL migration CLI for Postgres, written in Go (module `github.com/sjoedev/monarch`). It ships
as a single binary. For Node.js projects it is delivered through npm packages that wrap the binary.

## Commands
- Build: `go build ./...` (the binary: `go build -o monarch ./cmd/monarch`)
- Test: `go test ./...`
- Vet: `go vet ./...`
- Format: `gofmt -l .` must print nothing (`gofmt -w .` fixes it)
- npm wrapper tests: `node --test 'npm/**/*.test.js'` (Node >= 22). Plain `node --test npm/` does not find the tests,
  because Node treats a directory argument as a module to load.

Integration tests need Postgres. They run when `MONARCH_TEST_DATABASE_URL` is set (an admin connection string; each
test creates and drops its own database) and are skipped otherwise. In CI it is set.

## Layout
- `cmd/monarch/`: the `main` package, plus the testscript runner (`main_test.go`) and DB-level CLI tests.
- `internal/`: the implementation. `app` holds everything tied to the tool's name (use it instead of hard-coding
  `monarch`), `cli` parses arguments and prints, `config` loads `monarch.json`, flags and the dotenv file, `migration`
  handles files, `migrate` compares and applies, `db` talks to Postgres, `admin` implements the `db` commands, `errs`
  has the error codes and `version` the version string.
- `testdata/script/*.txtar`: CLI tests run by `testscript`. Scripts that need Postgres start with `[!db] skip`.
- `npm/monarch/`: the `@sjoedev/monarch` package. `bin/monarch.js` is a dependency-free launcher that runs the binary
  from the matching platform package. Its tests are in `npm/monarch/test/`.
- `npm/platforms/<platform>-<arch>/`: one package per target. The `bin/` folders are filled at release time and are
  not committed.

## Conventions
- Expected failures return an `*errs.Error` with a code from `internal/errs`. Add a new code there instead of
  returning a plain error. Usage errors (`errs.CodeUsage`) exit 2, other failures exit 1.
- CLI behaviour is tested with `testscript` (`testdata/script/`). Unit tests sit next to the code as `*_test.go`.
- Pure Go only: no cgo.
- SQL files are sent to Postgres whole, in one round trip. Never split them into statements on the client.
- The npm launcher stays plain JavaScript with no dependencies and no install scripts. Every `package.json` under
  `npm/` keeps the placeholder version `0.0.0`. The release process stamps the real version.
- `.github/workflows/` is only changed by a human. Don't edit it, and say so if a change is needed there.
