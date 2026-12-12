// Package db talks to Postgres: connecting, the migrations table, the advisory lock and SQL error text.
package db

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgconn/ctxwatch"

	"github.com/sjoedev/monarch/internal/errs"
)

// Conn is a single session. Target is the redacted "user@host:port/database".
type Conn struct {
	*pgx.Conn
	Target string
}

// Connect opens one connection. connString is read from the variable urlEnv,
// and envFileDisplay names the dotenv file that was also checked. No error
// contains the password or the connection string.
func Connect(ctx context.Context, connString, urlEnv, envFileDisplay string) (*Conn, error) {
	if connString == "" {
		return nil, errs.New(errs.CodeURLMissing, "%s is not set (checked the environment and %s).", urlEnv, envFileDisplay)
	}
	cfg, err := pgx.ParseConfig(connString)
	if err != nil {
		// pgx's message can quote the string, so it is dropped.
		return nil, errs.New(errs.CodeURLInvalid, "%s is not a valid connection string.", urlEnv)
	}
	return ConnectConfig(ctx, cfg)
}

// ConnectConfig opens one connection from a parsed config, with the same error
// handling as Connect. The pgx error stays wrapped as the cause of the
// CONNECTION_FAILED error, so callers can look for a SQLSTATE with errors.As.
func ConnectConfig(ctx context.Context, cfg *pgx.ConnConfig) (*Conn, error) {
	cfg = cfg.Copy()
	target := fmt.Sprintf("%s@%s:%d/%s", cfg.User, cfg.Host, cfg.Port, cfg.Database)

	// On Ctrl-C, ask the server to stop the running statement instead of only dropping the socket.
	cfg.BuildContextWatcherHandler = func(c *pgconn.PgConn) ctxwatch.Handler {
		return &pgconn.CancelRequestContextWatcherHandler{Conn: c, DeadlineDelay: 5 * time.Second}
	}

	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		reason := err
		var ce *pgconn.ConnectError
		if errors.As(err, &ce) && ce.Unwrap() != nil {
			reason = ce.Unwrap()
		}
		return nil, errs.Wrap(errs.CodeConnectionFailed, err, "could not connect to %s: %s", target, scrub(reason.Error(), cfg.Password))
	}
	return &Conn{Conn: conn, Target: target}, nil
}

// scrub removes the password from s.
func scrub(s, password string) string {
	if password == "" {
		return s
	}
	return strings.ReplaceAll(s, password, "***")
}
