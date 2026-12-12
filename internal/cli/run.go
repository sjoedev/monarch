package cli

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/sjoedev/monarch/internal/app"
	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/db"
	"github.com/sjoedev/monarch/internal/migrate"
	"github.com/sjoedev/monarch/internal/migration"
)

// errReported means the command already printed everything and only the exit code is left.
var errReported = errors.New("already reported")

var idPattern = regexp.MustCompile(`^\d{14}$`)

func (env Env) context() context.Context {
	if env.Ctx != nil {
		return env.Ctx
	}
	return context.Background()
}

func connect(ctx context.Context, cfg *config.Config) (*db.Conn, error) {
	return db.Connect(ctx, cfg.ConnectionString, cfg.URLEnv, cfg.DisplayPath(cfg.EnvFile))
}

func (inv *invocation) runPing(cfg *config.Config, env Env) error {
	ctx := env.context()
	conn, err := connect(ctx, cfg)
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())
	version, _, _ := strings.Cut(conn.PgConn().ParameterStatus("server_version"), " ")
	fmt.Fprintf(env.Stdout, "Connected to %s (PostgreSQL %s) ✅\n", conn.Target, version)
	return nil
}

func (inv *invocation) runStatus(cfg *config.Config, env Env) error {
	files, err := migration.Discover(cfg.MigrationsDir)
	if err != nil {
		return err
	}
	ctx := env.context()
	conn, err := connect(ctx, cfg)
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())
	plan, err := migrate.Status(ctx, conn, cfg.Table, files)
	if err != nil {
		return err
	}

	width := 0
	for _, m := range plan.Migrations {
		width = max(width, len(m.Stem)+3)
	}
	for _, m := range plan.Migrations {
		if m.Applied {
			fmt.Fprintf(env.Stdout, "%-*sapplied  %s\n", width, m.Stem, m.AppliedAt.UTC().Format("2006-01-02 15:04:05 UTC"))
		} else {
			fmt.Fprintf(env.Stdout, "%-*spending\n", width, m.Stem)
		}
	}
	if len(plan.Migrations) > 0 {
		fmt.Fprintln(env.Stdout)
	}
	fmt.Fprintf(env.Stdout, "%d applied, %d pending\n", len(plan.Migrations)-len(plan.Pending), len(plan.Pending))
	if len(plan.Problems) > 0 {
		fmt.Fprintf(env.Stdout, "\nProblems:\n")
		for _, p := range plan.Problems {
			fmt.Fprintf(env.Stdout, "  %-14s%s (%s)\n", p.Kind, p.Stem, p.Detail)
		}
		return errReported
	}
	if inv.check && len(plan.Pending) > 0 {
		return errReported
	}
	return nil
}

func (inv *invocation) runUp(cfg *config.Config, env Env) error {
	to := inv.to.val
	if to != "" && !idPattern.MatchString(to) {
		return usageError("--to takes a 14-digit migration ID, not %q.", to)
	}
	files, err := migration.Discover(cfg.MigrationsDir)
	if err != nil {
		return err
	}
	if to != "" && !hasID(files, to) {
		return usageError("no migration file with ID %s in %s.", to, cfg.DisplayPath(cfg.MigrationsDir))
	}

	ctx := env.context()
	conn, err := connect(ctx, cfg)
	if err != nil {
		return err
	}
	defer conn.Close(context.Background())

	res, err := applyUp(ctx, conn, cfg, files, to, env)
	if err != nil {
		return err
	}
	switch {
	case res.AlreadyApplied != "":
		fmt.Fprintf(env.Stdout, "%s is already applied. Nothing to do.\n", res.AlreadyApplied)
	case res.Applied == 0:
		fmt.Fprintln(env.Stdout, "Nothing to apply. Database is up to date.")
	default:
		fmt.Fprintf(env.Stdout, "%d applied.\n", res.Applied)
	}
	return nil
}

// applyUp runs migrate.Up and prints each applied migration. A failed migration
// is reported on stdout and stderr and returned as errReported.
func applyUp(ctx context.Context, conn *db.Conn, cfg *config.Config, files []migration.File, to string, env Env) (migrate.Result, error) {
	res, err := migrate.Up(ctx, conn, cfg.Table, files, migrate.Options{
		To:          to,
		LockTimeout: cfg.LockTimeout,
		Waiting:     func() { fmt.Fprintf(env.Stdout, "Waiting for another %s process to finish...\n", app.DisplayName) },
		Applied:     func(stem string) { fmt.Fprintf(env.Stdout, "%s applied ✅\n", stem) },
		DisplayPath: cfg.DisplayPath,
	})
	var failed *migrate.FailedError
	if errors.As(err, &failed) {
		fmt.Fprintf(env.Stdout, "%s ERROR ❌\n", failed.Stem)
		fmt.Fprintf(env.Stderr, "\nerror: %s\n\n%d applied, 1 failed.", failed.Message, failed.Applied)
		if failed.Remaining > 0 {
			fmt.Fprint(env.Stderr, " Later migrations were not attempted.")
		}
		fmt.Fprintln(env.Stderr)
		return res, errReported
	}
	return res, err
}

func hasID(files []migration.File, id string) bool {
	for _, f := range files {
		if f.ID == id {
			return true
		}
	}
	return false
}
