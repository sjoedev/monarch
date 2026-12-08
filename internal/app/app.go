// Package app holds everything tied to the tool's name, so renaming the tool
// is a change to this file (plus the module path and the README).
package app

const (
	// Name is the name as typed on the command line and used in identifiers.
	Name = "monarch"
	// DisplayName is the name as written in prose: help text and messages.
	DisplayName = "Monarch"
	// ConfigFile is the default config file name.
	ConfigFile = "monarch.json"
	// DefaultTable is the default migrations table.
	DefaultTable = "monarch_migrations"
	// DefaultDir is the default base folder.
	DefaultDir = "db"
	// DefaultEnvFile is the default dotenv file.
	DefaultEnvFile = ".env"
	// DefaultURLEnv is the default variable holding the connection string.
	DefaultURLEnv = "DATABASE_URL"
	// NoTransactionDirective is the header line that opts a migration out of its transaction.
	NoTransactionDirective = "-- " + Name + ":no-transaction"
)

// DefaultAllowedHosts returns a fresh copy of the hosts the dev commands may target by default.
func DefaultAllowedHosts() []string {
	return []string{"localhost", "127.0.0.1", "::1"}
}
