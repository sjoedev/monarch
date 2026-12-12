package cli

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"

	"github.com/sjoedev/monarch/internal/app"
	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/errs"
	"github.com/sjoedev/monarch/internal/migration"
)

var dbCommands = []string{"create", "drop", "seed", "reset"}

// validate checks the command and its arguments before anything touches the disk.
func (inv *invocation) validate() error {
	switch inv.command {
	case "ping", "status", "init", "up":
		return inv.expectArgs(inv.command, 0)
	case "new":
		if err := inv.expectArgs("new", 1); err != nil {
			return err
		}
		if len(inv.args) == 1 {
			_, err := migration.Slugify(inv.args[0])
			return err
		}
		return nil
	case "db":
		if len(inv.args) == 0 {
			return usageError("missing db command (%s).", strings.Join(dbCommands, ", "))
		}
		if !slices.Contains(dbCommands, inv.args[0]) {
			return usageError("unknown db command '%s'.", inv.args[0])
		}
		if len(inv.args) > 1 {
			return usageError("unexpected argument '%s' for `db %s`.", inv.args[1], inv.args[0])
		}
		return nil
	}
	return usageError("unknown command '%s'.", inv.command)
}

// expectArgs allows at most max positionals after the command.
func (inv *invocation) expectArgs(command string, max int) error {
	if len(inv.args) > max {
		return usageError("unexpected argument '%s' for `%s`.", inv.args[max], command)
	}
	return nil
}

func (inv *invocation) execute(cfg *config.Config, env Env) error {
	switch inv.command {
	case "init":
		return inv.runInit(cfg, env)
	case "new":
		return inv.runNew(cfg, env)
	case "ping":
		return inv.runPing(cfg, env)
	case "status":
		return inv.runStatus(cfg, env)
	case "up":
		return inv.runUp(cfg, env)
	}
	return notImplemented("db " + inv.args[0])
}

func notImplemented(command string) error {
	return errs.New(errs.CodeNotImplemented, "`%s` is not implemented yet.", command)
}

func (inv *invocation) runInit(cfg *config.Config, env Env) error {
	var seedFile, configFile string
	if inv.seed {
		seedFile = cfg.SeedFile
	}
	if inv.withConfig {
		configFile = filepath.Join(cfg.Root, app.ConfigFile)
	}
	results, err := migration.Scaffold(cfg.MigrationsDir, seedFile, configFile)
	if err != nil {
		return err
	}
	for _, r := range results {
		shown := cfg.DisplayPath(r.Path)
		if r.Path == cfg.MigrationsDir {
			shown += "/"
		}
		if r.Created {
			fmt.Fprintf(env.Stdout, "Created %s\n", shown)
		} else {
			fmt.Fprintf(env.Stdout, "%s already exists, skipping.\n", shown)
		}
	}
	return nil
}

func (inv *invocation) runNew(cfg *config.Config, env Env) error {
	name := ""
	if len(inv.args) == 1 {
		name = inv.args[0]
	}
	created, err := migration.Create(cfg.MigrationsDir, name, env.Now())
	if err != nil {
		return err
	}
	fmt.Fprintf(env.Stdout, "Created %s\n", cfg.DisplayPath(created.Path))
	return nil
}
