// Package config resolves settings from flags, monarch.json and defaults.
package config

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/sjoedev/monarch/internal/app"
	"github.com/sjoedev/monarch/internal/errs"
)

// Settings are the values that flags and monarch.json can set. The zero value
// of a field (or a nil slice) means "not set".
type Settings struct {
	Dir, Table, EnvFile, URLEnv, LockTimeout string
	AllowedHosts                             []string
}

// Options controls Load.
type Options struct {
	// WorkDir is the project root. "" means the current directory.
	WorkDir string
	// ConfigPath is the --config value. "" means <WorkDir>/monarch.json, which is optional.
	ConfigPath string
	// Flags has the highest precedence.
	Flags Settings
	// LookupEnv reads environment variables. nil means os.LookupEnv.
	LookupEnv func(string) (string, bool)
}

// Config is a fully resolved configuration.
type Config struct {
	// Root is the absolute project root.
	Root string
	// ConfigFile is the absolute path of the config file that was read, or "".
	ConfigFile string
	// Dir is the absolute base folder.
	Dir string
	// MigrationsDir is Dir/migrations.
	MigrationsDir string
	// SeedFile is Dir/seed.sql.
	SeedFile     string
	Table        TableName
	EnvFile      string
	URLEnv       string
	AllowedHosts []string
	// LockTimeout is "" when unset.
	LockTimeout string
	// ConnectionString is "" when not found. It is not validated here.
	ConnectionString string
}

// Load resolves the configuration. Precedence is flags, then monarch.json, then defaults.
func Load(opts Options) (*Config, error) {
	root := opts.WorkDir
	if root == "" {
		wd, err := os.Getwd()
		if err != nil {
			return nil, err
		}
		root = wd
	}
	root, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	lookup := opts.LookupEnv
	if lookup == nil {
		lookup = os.LookupEnv
	}

	configFile := resolve(root, app.ConfigFile)
	if opts.ConfigPath != "" {
		configFile = resolve(root, opts.ConfigPath)
	}
	file, err := readFile(configFile, displayPath(root, configFile), opts.ConfigPath != "")
	if err != nil {
		return nil, err
	}
	if file == nil {
		file = &Settings{}
		configFile = ""
	}

	// Flag paths resolve against the root, config file paths against the file's own folder.
	pathSetting := func(flag, fromFile, fallback string) string {
		switch {
		case flag != "":
			return resolve(root, flag)
		case fromFile != "":
			return resolve(filepath.Dir(configFile), fromFile)
		}
		return resolve(root, fallback)
	}

	f := opts.Flags
	tableName := first(f.Table, file.Table, app.DefaultTable)
	table, err := ParseTableName(tableName)
	if err != nil {
		if f.Table != "" {
			return nil, errs.New(errs.CodeConfigInvalid, "--table: %s", err)
		}
		return nil, err
	}

	c := &Config{
		Root:         root,
		ConfigFile:   configFile,
		Dir:          pathSetting(f.Dir, file.Dir, app.DefaultDir),
		Table:        table,
		EnvFile:      pathSetting(f.EnvFile, file.EnvFile, app.DefaultEnvFile),
		URLEnv:       first(f.URLEnv, file.URLEnv, app.DefaultURLEnv),
		AllowedHosts: app.DefaultAllowedHosts(),
		LockTimeout:  first(f.LockTimeout, file.LockTimeout),
	}
	if hosts := firstHosts(f.AllowedHosts, file.AllowedHosts); hosts != nil {
		c.AllowedHosts = hosts
	}
	c.MigrationsDir = filepath.Join(c.Dir, "migrations")
	c.SeedFile = filepath.Join(c.Dir, "seed.sql")

	c.ConnectionString, err = LookupConnectionString(c.URLEnv, c.EnvFile, lookup)
	if err != nil {
		return nil, err
	}
	return c, nil
}

// DisplayPath shows p relative to the project root with forward slashes, or
// as is when it is outside the root.
func (c *Config) DisplayPath(p string) string {
	return displayPath(c.Root, p)
}

func displayPath(root, p string) string {
	rel, err := filepath.Rel(root, p)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return p
	}
	return filepath.ToSlash(rel)
}

// resolve joins p onto base unless p is already absolute.
func resolve(base, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Join(base, p)
}

// first returns the first non-empty value, or "".
func first(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func firstHosts(lists ...[]string) []string {
	for _, l := range lists {
		if l != nil {
			return append([]string{}, l...)
		}
	}
	return nil
}
