// Package admin implements the db commands: safety checks, confirmation, and creating, dropping and seeding databases.
package admin

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/sjoedev/monarch/internal/app"
	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/db"
	"github.com/sjoedev/monarch/internal/errs"
)

// systemDatabases are never dropped or reset, even with --force.
var systemDatabases = []string{"postgres", "template0", "template1"}

// HostAllowed reports whether a db command may touch host. An empty host or a
// Unix socket path (starting with "/") is always allowed. Otherwise host must
// match an entry of allowed, ignoring case and the brackets around IPv6
// literals. Two IP literals match when they are the same address.
func HostAllowed(host string, allowed []string) bool {
	if host == "" || strings.HasPrefix(host, "/") {
		return true
	}
	host = normalizeHost(host)
	addr, hostIsIP := parseIP(host)
	for _, a := range allowed {
		a = normalizeHost(a)
		if a == host {
			return true
		}
		if other, ok := parseIP(a); ok && hostIsIP && other == addr {
			return true
		}
	}
	return false
}

func normalizeHost(h string) string {
	h = strings.TrimSuffix(strings.TrimPrefix(h, "["), "]")
	return strings.ToLower(h)
}

func parseIP(s string) (netip.Addr, bool) {
	addr, err := netip.ParseAddr(s)
	return addr, err == nil
}

// CheckOptions controls Check.
type CheckOptions struct {
	// Command is shown in messages, e.g. "db drop".
	Command string
	// Force skips the host check, and only that.
	Force bool
	// Destructive also refuses postgres, template0 and template1, even with Force.
	Destructive bool
}

// Target is what a db command will touch.
type Target struct {
	// Database is the configured database, or the user name when empty (the Postgres default).
	Database string
	// Host is the first host, for messages.
	Host string
	Port uint16
	// Config is the parsed configuration used to connect.
	Config *pgx.ConnConfig
}

// Check validates the connection string and decides whether the command may run.
// It never touches the network.
func Check(cfg *config.Config, opts CheckOptions) (Target, error) {
	if cfg.ConnectionString == "" {
		return Target{}, errs.New(errs.CodeURLMissing, "%s is not set (checked the environment and %s).",
			cfg.URLEnv, cfg.DisplayPath(cfg.EnvFile))
	}
	pc, err := pgx.ParseConfig(cfg.ConnectionString)
	if err != nil {
		// pgx's message can quote the string, so it is dropped.
		return Target{}, errs.New(errs.CodeURLInvalid, "%s is not a valid connection string.", cfg.URLEnv)
	}
	t := Target{Database: pc.Database, Host: pc.Host, Port: pc.Port, Config: pc}
	if t.Database == "" {
		t.Database = pc.User
	}

	if opts.Destructive && slices.Contains(systemDatabases, t.Database) {
		return Target{}, errs.New(errs.CodeProtectedDatabase,
			"Refusing to run `%s` against %s: it is a system database.", opts.Command, t.Database)
	}
	if opts.Force {
		return t, nil
	}
	hosts := []string{pc.Host}
	for _, fb := range pc.Fallbacks {
		hosts = append(hosts, fb.Host)
	}
	for _, h := range hosts {
		if !HostAllowed(h, cfg.AllowedHosts) {
			return Target{}, errs.New(errs.CodeHostNotAllowed,
				"Refusing to run `%s` against %s: host is not in\nallowedHosts (%s). db commands are for local\ndatabases. Add the host to allowedHosts in %s, or pass --force.",
				opts.Command, h, strings.Join(cfg.AllowedHosts, ", "), app.ConfigFile)
		}
	}
	return t, nil
}

// Confirm asks before a destructive command. yes skips the question. Without a
// terminal it fails with NOT_CONFIRMED. Otherwise it writes question and a
// prompt to out and reads one line from in: "y" or "yes" in any case
// continues, anything else (including EOF) fails with ABORTED. verb is "drop" or "reset".
func Confirm(in io.Reader, out io.Writer, isTerminal, yes bool, question, verb, database string) error {
	if yes {
		return nil
	}
	if !isTerminal {
		return errs.New(errs.CodeNotConfirmed,
			"Refusing to %s %s without confirmation: not running in a terminal. Pass --yes to continue.", verb, database)
	}
	fmt.Fprint(out, question+" Continue? [y/N] ")
	var line string
	if in != nil {
		line, _ = bufio.NewReader(in).ReadString('\n')
	}
	switch strings.ToLower(strings.TrimSpace(line)) {
	case "y", "yes":
		return nil
	}
	return errs.New(errs.CodeAborted, "Aborted.")
}

// maintenance connects to postgres, or template1 when postgres does not exist.
func maintenance(ctx context.Context, t Target) (*db.Conn, error) {
	cfg := t.Config.Copy()
	cfg.Database = "postgres"
	conn, err := db.ConnectConfig(ctx, cfg)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "3D000" {
		cfg.Database = "template1"
		return db.ConnectConfig(ctx, cfg)
	}
	return conn, err
}

// Create creates the target database. It fails with DB_EXISTS if it is already there.
func Create(ctx context.Context, t Target) error {
	conn, err := maintenance(ctx, t)
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())
	_, err = conn.Exec(ctx, "create database "+pgx.Identifier{t.Database}.Sanitize())
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "42P04" {
		return errs.New(errs.CodeDBExists, "Database %s already exists.", t.Database)
	}
	return err
}

// Drop drops the target database, disconnecting other sessions. It reports
// false when the database does not exist.
func Drop(ctx context.Context, t Target) (dropped bool, err error) {
	conn, err := maintenance(ctx, t)
	if err != nil {
		return false, err
	}
	defer conn.Close(context.Background())
	var exists bool
	if err := conn.QueryRow(ctx, "select exists (select 1 from pg_database where datname = $1)", t.Database).Scan(&exists); err != nil {
		return false, err
	}
	if !exists {
		return false, nil
	}
	_, err = conn.Exec(ctx, "drop database "+pgx.Identifier{t.Database}.Sanitize()+" with (force)")
	return err == nil, err
}

// Seed runs text, the contents of file, in one transaction against the target database.
func Seed(ctx context.Context, t Target, text, file string) error {
	conn, err := db.ConnectConfig(ctx, t.Config)
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())
	if err := seed(ctx, conn, text); err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) {
			return errs.Wrap(errs.CodeSeedFailed, err, "%s", db.FormatSQLError(pgErr, text, file))
		}
		return errs.Wrap(errs.CodeSeedFailed, err, "%s", err)
	}
	return nil
}

func seed(ctx context.Context, conn *db.Conn, text string) error {
	if _, err := conn.Exec(ctx, "begin"); err != nil {
		return err
	}
	if err := conn.Run(ctx, text); err != nil {
		// A failed rollback adds nothing: the session is closed right after.
		_, _ = conn.Exec(context.WithoutCancel(ctx), "rollback")
		return err
	}
	_, err := conn.Exec(ctx, "commit")
	return err
}
