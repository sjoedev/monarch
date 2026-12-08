package cli

import (
	"flag"
	"io"
	"strings"

	"github.com/sjoedev/monarch/internal/errs"
)

// strFlag is a string flag that remembers whether it was given, so that an
// explicit empty value can be rejected.
type strFlag struct {
	val string
	set bool
}

func (s *strFlag) String() string { return s.val }

func (s *strFlag) Set(v string) error {
	s.val, s.set = v, true
	return nil
}

// commandFlags maps flags that only make sense for one command to that command.
var commandFlags = []struct{ flag, command string }{
	{"seed", "init"},
	{"with-config", "init"},
	{"check", "status"},
	{"to", "up"},
	{"force", "db"},
	{"yes", "db"},
}

// invocation is a parsed command line.
type invocation struct {
	command     string
	args        []string // positionals after the command
	help        bool
	version     bool
	dir         strFlag
	table       strFlag
	envFile     strFlag
	urlEnv      strFlag
	lockTimeout strFlag
	configPath  strFlag
	to          strFlag
	seed        bool
	withConfig  bool
	force       bool
	yes         bool
	check       bool
}

func usageError(format string, args ...any) error {
	return errs.New(errs.CodeUsage, format, args...)
}

// parseArgs parses flags and positionals, which may be interspersed. Anything
// after a literal "--" is positional. Problems are usage errors.
func parseArgs(args []string) (*invocation, error) {
	inv := &invocation{}
	fs := flag.NewFlagSet("", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	strs := []struct {
		name string
		f    *strFlag
	}{
		{"dir", &inv.dir}, {"table", &inv.table}, {"env-file", &inv.envFile}, {"url-env", &inv.urlEnv},
		{"lock-timeout", &inv.lockTimeout}, {"config", &inv.configPath}, {"to", &inv.to},
	}
	for _, s := range strs {
		fs.Var(s.f, s.name, "")
	}
	for name, p := range map[string]*bool{
		"seed": &inv.seed, "with-config": &inv.withConfig, "force": &inv.force, "yes": &inv.yes,
		"check": &inv.check, "help": &inv.help, "h": &inv.help, "version": &inv.version, "v": &inv.version,
	} {
		fs.BoolVar(p, name, false, "")
	}

	flagArgs, positionals := splitArgs(fs, args)
	if err := fs.Parse(flagArgs); err != nil {
		return nil, usageError("%s", describeFlagError(err))
	}
	for _, s := range strs {
		if s.f.set && s.f.val == "" {
			return nil, usageError("flag --%s needs a non-empty value", s.name)
		}
	}

	if inv.help || inv.version {
		return inv, nil
	}
	if len(positionals) == 0 {
		return nil, usageError("missing command.")
	}
	inv.command, inv.args = positionals[0], positionals[1:]

	given := map[string]bool{}
	fs.Visit(func(f *flag.Flag) { given[f.Name] = true })
	for _, cf := range commandFlags {
		if given[cf.flag] && inv.command != cf.command {
			return nil, usageError("flag --%s is only valid with `%s`.", cf.flag, cf.command)
		}
	}
	return inv, nil
}

// splitArgs separates flag tokens (a flag and its value) from positionals,
// so that flags may appear anywhere.
func splitArgs(fs *flag.FlagSet, args []string) (flagArgs, positionals []string) {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" {
			return flagArgs, append(positionals, args[i+1:]...)
		}
		if len(a) < 2 || a[0] != '-' {
			positionals = append(positionals, a)
			continue
		}
		flagArgs = append(flagArgs, a)
		name := strings.TrimLeft(a, "-")
		if strings.Contains(name, "=") {
			continue
		}
		if f := fs.Lookup(name); f != nil && !isBool(f) && i+1 < len(args) {
			i++
			flagArgs = append(flagArgs, args[i])
		}
	}
	return flagArgs, positionals
}

func isBool(f *flag.Flag) bool {
	b, ok := f.Value.(interface{ IsBoolFlag() bool })
	return ok && b.IsBoolFlag()
}

// describeFlagError rewrites the flag package's messages in this tool's style.
func describeFlagError(err error) string {
	msg := err.Error()
	if name, ok := strings.CutPrefix(msg, "flag provided but not defined: -"); ok {
		return "unknown flag --" + strings.TrimLeft(name, "-")
	}
	if name, ok := strings.CutPrefix(msg, "flag needs an argument: -"); ok {
		return "flag --" + strings.TrimLeft(name, "-") + " needs a value"
	}
	return msg
}
