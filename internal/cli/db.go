package cli

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"

	"github.com/sjoedev/monarch/internal/admin"
	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/db"
	"github.com/sjoedev/monarch/internal/errs"
	"github.com/sjoedev/monarch/internal/migration"
)

// runDB runs one of the db subcommands. The host and system database checks
// come first, then the confirmation, then everything else.
func (inv *invocation) runDB(cfg *config.Config, env Env) error {
	sub := inv.args[0]
	destructive := sub == "drop" || sub == "reset"
	t, err := admin.Check(cfg, admin.CheckOptions{Command: "db " + sub, Force: inv.force, Destructive: destructive})
	if err != nil {
		return err
	}
	ctx := env.context()
	switch sub {
	case "create":
		if err := admin.Create(ctx, t); err != nil {
			return err
		}
		fmt.Fprintf(env.Stdout, "Created %s\n", t.Database)
	case "drop":
		question := fmt.Sprintf("This will DROP %s on %s:%d.", t.Database, t.Host, t.Port)
		if err := inv.confirm(env, question, "drop", t.Database); err != nil {
			return err
		}
		dropped, err := admin.Drop(ctx, t)
		if err != nil {
			return err
		}
		if dropped {
			fmt.Fprintf(env.Stdout, "Dropped %s\n", t.Database)
		} else {
			fmt.Fprintf(env.Stdout, "Database %s does not exist.\n", t.Database)
		}
	case "seed":
		text, _, err := readSeed(cfg)
		if err != nil {
			return err
		}
		if err := admin.Seed(ctx, t, text, cfg.DisplayPath(cfg.SeedFile)); err != nil {
			return err
		}
		fmt.Fprintf(env.Stdout, "Seeded from %s ✅\n", cfg.DisplayPath(cfg.SeedFile))
	case "reset":
		question := fmt.Sprintf("This will DROP and recreate %s on %s:%d.", t.Database, t.Host, t.Port)
		if err := inv.confirm(env, question, "reset", t.Database); err != nil {
			return err
		}
		return runReset(ctx, cfg, env, t)
	}
	return nil
}

func (inv *invocation) confirm(env Env, question, verb, database string) error {
	return admin.Confirm(env.Stdin, env.Stdout, env.StdinIsTerminal, inv.yes, question, verb, database)
}

// readSeed returns the normalized seed file, and false when it does not exist.
func readSeed(cfg *config.Config) (string, bool, error) {
	b, err := os.ReadFile(cfg.SeedFile)
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, errs.New(errs.CodeSeedMissing, "Seed file not found: %s", cfg.DisplayPath(cfg.SeedFile))
	}
	if err != nil {
		return "", false, err
	}
	return string(migration.Normalize(b)), true, nil
}

// runReset drops and recreates the database, applies every migration and seeds it.
// Everything that can fail without side effects is checked before the drop.
func runReset(ctx context.Context, cfg *config.Config, env Env, t admin.Target) error {
	files, err := migration.Discover(cfg.MigrationsDir)
	if err != nil {
		return err
	}
	seedText, hasSeed, err := readSeed(cfg)
	if err != nil && !errs.HasCode(err, errs.CodeSeedMissing) {
		return err
	}

	dropped, err := admin.Drop(ctx, t)
	if err != nil {
		return err
	}
	if dropped {
		fmt.Fprintf(env.Stdout, "Dropped %s\n", t.Database)
	}
	if err := admin.Create(ctx, t); err != nil {
		return err
	}
	fmt.Fprintf(env.Stdout, "Created %s\n", t.Database)

	conn, err := db.ConnectConfig(ctx, t.Config)
	if err != nil {
		return err
	}
	_, err = applyUp(ctx, conn, cfg, files, "", env)
	conn.Close(context.Background())
	if err != nil {
		return err
	}

	if !hasSeed {
		fmt.Fprintln(env.Stdout, "No seed file, skipping.")
		return nil
	}
	if err := admin.Seed(ctx, t, seedText, cfg.DisplayPath(cfg.SeedFile)); err != nil {
		return err
	}
	fmt.Fprintf(env.Stdout, "Seeded from %s ✅\n", cfg.DisplayPath(cfg.SeedFile))
	return nil
}
