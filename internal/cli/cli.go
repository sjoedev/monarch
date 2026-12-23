// Package cli is the command-line layer: argument parsing, commands and output.
package cli

import (
	"context"
	"errors"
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
	// exitInterrupted is 128 + SIGINT.
	exitInterrupted = 130
)

// Env is everything the CLI reads from and writes to, so tests can replace it.
type Env struct {
	Stdout, Stderr io.Writer
	// Stdin is read for confirmations. nil means empty input.
	Stdin io.Reader
	// StdinIsTerminal tells whether Stdin is an interactive terminal.
	StdinIsTerminal bool
	// Ctx is cancelled on interrupt. nil means context.Background().
	Ctx context.Context
	// Dir is the working directory.
	Dir       string
	LookupEnv func(string) (string, bool)
	Now       func() time.Time
}

// Run executes the CLI with the arguments after the program name and returns the exit code.
func Run(args []string, env Env) int {
	err := run(args, env)
	if env.Ctx != nil && env.Ctx.Err() != nil {
		fmt.Fprintln(env.Stderr, "error: interrupted")
		return exitInterrupted
	}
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
	if errors.Is(err, errReported) {
		return exitFailure
	}
	if errs.HasCode(err, errs.CodeAborted) {
		fmt.Fprintln(stderr, err)
		return exitFailure
	}
	if errs.HasCode(err, errs.CodeSeedFailed) {
		// Formatted like a failed migration: the source excerpt is not prefixed line by line.
		fmt.Fprintf(stderr, "error: %s\n", err)
		return exitFailure
	}
	if errs.HasCode(err, errs.CodeUsage) {
		fmt.Fprintf(stderr, "error: %s\n\n%s", err, usageText())
		return exitUsage
	}
	for _, line := range strings.Split(err.Error(), "\n") {
		fmt.Fprintf(stderr, "error: %s\n", line)
	}
	return exitFailure
}
