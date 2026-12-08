// Package cli is the command-line layer: argument parsing, commands and output.
package cli

import (
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/errs"
	"github.com/sjoedev/monarch/internal/version"
)

// Exit codes.
const (
	exitOK      = 0
	exitFailure = 1
	exitUsage   = 2
)

// Env is everything the CLI reads from and writes to, so tests can replace it.
type Env struct {
	Stdout, Stderr io.Writer
	// Dir is the working directory.
	Dir       string
	LookupEnv func(string) (string, bool)
	Now       func() time.Time
}

// Run executes the CLI with the arguments after the program name and returns the exit code.
func Run(args []string, env Env) int {
	err := run(args, env)
	if err == nil {
		return exitOK
	}
	return report(err, env.Stderr)
}

func run(args []string, env Env) error {
	inv, err := parseArgs(args)
	if err != nil {
		return err
	}
	if inv.help {
		_, err := io.WriteString(env.Stdout, usageText())
		return err
	}
	if inv.version {
		_, err := fmt.Fprintln(env.Stdout, version.String())
		return err
	}
	if err := inv.validate(); err != nil {
		return err
	}

	cfg, err := config.Load(config.Options{
		WorkDir:    env.Dir,
		ConfigPath: inv.configPath.val,
		Flags: config.Settings{
			Dir: inv.dir.val, Table: inv.table.val, EnvFile: inv.envFile.val,
			URLEnv: inv.urlEnv.val, LockTimeout: inv.lockTimeout.val,
		},
		LookupEnv: env.LookupEnv,
	})
	if err != nil {
		return err
	}
	return inv.execute(cfg, env)
}

// report prints a failure and returns the exit code.
func report(err error, stderr io.Writer) int {
	if errs.HasCode(err, errs.CodeUsage) {
		fmt.Fprintf(stderr, "error: %s\n\n%s", err, usageText())
		return exitUsage
	}
	for _, line := range strings.Split(err.Error(), "\n") {
		fmt.Fprintf(stderr, "error: %s\n", line)
	}
	return exitFailure
}
