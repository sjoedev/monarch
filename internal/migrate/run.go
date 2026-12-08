package migrate

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"

	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/db"
	"github.com/sjoedev/monarch/internal/errs"
	"github.com/sjoedev/monarch/internal/migration"
)

// Status compares the files with the database without locking or creating anything.
// A table that does not exist yet means nothing is applied.
func Status(ctx context.Context, conn *db.Conn, name config.TableName, files []migration.File) (Plan, error) {
	table, err := conn.ResolveTable(ctx, name)
	if err != nil {
		return Plan{}, err
	}
	exists, err := conn.Exists(ctx, table)
	if err != nil {
		return Plan{}, err
	}
	var rows []AppliedRow
	if exists {
		if rows, err = appliedRows(ctx, conn, table); err != nil {
			return Plan{}, err
		}
	}
	return Compare(files, rows), nil
}

// Options controls Up.
type Options struct {
	// To is the ID of the last migration to apply, or "" for all.
	To string
	// LockTimeout is applied as the session's lock_timeout once the advisory lock is held. "" leaves it unset.
	LockTimeout string
	// Waiting is called if another process holds the advisory lock.
	Waiting func()
	// Applied is called after each migration is recorded.
	Applied func(stem string)
	// DisplayPath shows a file's path in error messages. nil shows it as is.
	DisplayPath func(string) string
}

// Result summarizes a successful Up.
type Result struct {
	// Applied counts the migrations applied in this run.
	Applied int
	// AlreadyApplied is the stem of the --to migration when it was applied before, else "".
	AlreadyApplied string
}

// FailedError is a migration that failed. Everything before it stays applied.
type FailedError struct {
	Stem string
	// Message is the formatted failure, possibly several lines.
	Message string
	// Applied is the number applied before the failure; Remaining the ones after it that were not attempted.
	Applied, Remaining int
	Err                error
}

// Error returns the message.
func (e *FailedError) Error() string { return e.Message }

// Unwrap returns the cause.
func (e *FailedError) Unwrap() error { return e.Err }

// Up applies the pending files in ID order under the advisory lock. It
// refuses to run anything when the files and rows disagree.
func Up(ctx context.Context, conn *db.Conn, name config.TableName, files []migration.File, opts Options) (Result, error) {
	table, err := conn.ResolveTable(ctx, name)
	if err != nil {
		return Result{}, err
	}
	if err := conn.Lock(ctx, db.LockKey(table.String()), opts.Waiting); err != nil {
		return Result{}, err
	}
	if opts.LockTimeout != "" {
		if _, err := conn.Exec(ctx, "select set_config('lock_timeout', $1, false)", opts.LockTimeout); err != nil {
			msg := err.Error()
			var pgErr *pgconn.PgError
			if errors.As(err, &pgErr) {
				msg = pgErr.Message
			}
			return Result{}, errs.Wrap(errs.CodeConfigInvalid, err, "invalid lockTimeout %q: %s", opts.LockTimeout, msg)
		}
	}
	if err := conn.Ensure(ctx, table); err != nil {
		return Result{}, err
	}
	rows, err := appliedRows(ctx, conn, table)
	if err != nil {
		return Result{}, err
	}
	plan := Compare(files, rows)
	if err := problemsError(plan.Problems); err != nil {
		return Result{}, err
	}

	pending := plan.Pending
	if opts.To != "" {
		for _, e := range plan.Migrations {
			if e.ID == opts.To && e.Applied {
				return Result{AlreadyApplied: e.Stem}, nil
			}
		}
		n := 0
		for n < len(pending) && pending[n].ID <= opts.To {
			n++
		}
		pending = pending[:n]
	}

	var res Result
	for i, f := range pending {
		if err := apply(ctx, conn, table, f); err != nil {
			if ctx.Err() != nil {
				return res, ctx.Err()
			}
			return res, &FailedError{
				Stem: f.Stem, Message: failureMessage(err, f, opts.DisplayPath), Applied: res.Applied,
				Remaining: len(pending) - i - 1, Err: err,
			}
		}
		res.Applied++
		if opts.Applied != nil {
			opts.Applied(f.Stem)
		}
	}
	return res, nil
}

func appliedRows(ctx context.Context, conn *db.Conn, table db.Table) ([]AppliedRow, error) {
	rows, err := conn.Applied(ctx, table)
	if err != nil {
		return nil, err
	}
	out := make([]AppliedRow, len(rows))
	for i, r := range rows {
		out[i] = AppliedRow{ID: r.ID, Name: r.Name, Checksum: r.Checksum, AppliedAt: r.AppliedAt}
	}
	return out, nil
}

// problemsError explains every problem together, or returns nil.
func problemsError(problems []Problem) error {
	if len(problems) == 0 {
		return nil
	}
	code := errs.CodeOutOfOrder
	parts := make([]string, len(problems))
	for i, p := range problems {
		parts[i] = p.Explain()
		if p.Kind != OutOfOrder {
			code = errs.CodeDrift
		}
	}
	return errs.New(code, "%s", strings.Join(parts, "\n\n"))
}

// recordError is a failure to save the migration's row. ranAlready is set when the
// change itself was not rolled back (no-transaction files).
type recordError struct {
	err        error
	ranAlready bool
}

func (e *recordError) Error() string { return e.err.Error() }
func (e *recordError) Unwrap() error { return e.err }

// apply runs one file and records it. Transactional files commit the row with the change.
func apply(ctx context.Context, conn *db.Conn, table db.Table, f migration.File) error {
	text := string(f.Text)
	if f.NoTransaction {
		if err := conn.Run(ctx, text); err != nil {
			return err
		}
		if err := conn.Record(ctx, table, f.ID, f.Slug, f.Checksum); err != nil {
			return &recordError{err, true}
		}
		return nil
	}
	if err := conn.Run(ctx, "begin"); err != nil {
		return err
	}
	err := conn.Run(ctx, text)
	if err == nil {
		if rerr := conn.Record(ctx, table, f.ID, f.Slug, f.Checksum); rerr != nil {
			err = &recordError{err: rerr}
		}
	}
	if err == nil {
		err = conn.Run(ctx, "commit")
	}
	if err != nil {
		_ = conn.Run(ctx, "rollback") // best effort: the session may already be gone
	}
	return err
}

func failureMessage(err error, f migration.File, display func(string) string) string {
	var pgErr *pgconn.PgError
	isPg := errors.As(err, &pgErr)
	var rec *recordError
	switch {
	case errors.As(err, &rec):
		msg := err.Error()
		if isPg {
			msg = pgErr.Message
		}
		if rec.ranAlready {
			return "the change ran but was not recorded in the migrations table: " + msg
		}
		return "could not record the migration in the migrations table: " + msg
	case isPg:
		path := f.Path
		if display != nil {
			path = display(path)
		}
		return db.FormatSQLError(pgErr, string(f.Text), path)
	}
	return err.Error()
}
