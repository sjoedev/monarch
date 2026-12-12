package cli

import (
	"fmt"

	"github.com/sjoedev/monarch/internal/app"
)

// usageText returns the help text, ending with a newline.
func usageText() string {
	return fmt.Sprintf(`%[2]s: forward-only SQL migrations for Postgres.

Usage: %[1]s <command> [options]

Commands:
  ping                           Test the connection settings
  status [--check]               Show applied, pending and problem migrations
  init [--seed] [--with-config]  Create the migrations folder
  new [name]                     Create a migration file
  up [--to <id>]                 Apply pending migrations
  db create                      Create the database (dev only)
  db drop                        Drop the database (dev only)
  db seed                        Run seed.sql (dev only)
  db reset                       Drop, create, migrate and seed (dev only)

Options:
  --dir <path>                   Base folder (default: %[3]s)
  --table <name>                 Migrations table, optionally schema-qualified (default: %[4]s)
  --env-file <path>              Dotenv file to read (default: %[5]s)
  --url-env <NAME>               Variable holding the connection string (default: %[6]s)
  --lock-timeout <value>         Postgres lock_timeout for migrations, such as 5s
  --config <path>                Config file to read (default: ./%[7]s)
  --seed                         With init: also create an empty seed.sql
  --with-config                  With init: also create %[7]s
  --check                        With status: exit 1 when migrations are pending
  --to <id>                      With up: stop after this migration ID
  --force                        Let db commands run against hosts outside allowedHosts
  --yes                          Skip the confirmation prompt on db drop and db reset
  -h, --help                     Show this help
  -v, --version                  Show the version
`, app.Name, app.DisplayName, app.DefaultDir, app.DefaultTable, app.DefaultEnvFile, app.DefaultURLEnv, app.ConfigFile)
}
