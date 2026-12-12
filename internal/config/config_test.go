package config_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/errs"
)

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func noEnv(string) (string, bool) { return "", false }

func envOf(m map[string]string) func(string) (string, bool) {
	return func(k string) (string, bool) { v, ok := m[k]; return v, ok }
}

func load(t *testing.T, opts config.Options) *config.Config {
	t.Helper()
	if opts.LookupEnv == nil {
		opts.LookupEnv = noEnv
	}
	c, err := config.Load(opts)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	return c
}

func TestDefaults(t *testing.T) {
	root := t.TempDir()
	c := load(t, config.Options{WorkDir: root})
	if c.Root != root || c.ConfigFile != "" {
		t.Fatalf("root=%q configFile=%q", c.Root, c.ConfigFile)
	}
	if c.Dir != filepath.Join(root, "db") || c.MigrationsDir != filepath.Join(root, "db", "migrations") ||
		c.SeedFile != filepath.Join(root, "db", "seed.sql") {
		t.Fatalf("dirs: %+v", c)
	}
	if c.Table.String() != "monarch_migrations" || c.EnvFile != filepath.Join(root, ".env") || c.URLEnv != "DATABASE_URL" {
		t.Fatalf("settings: %+v", c)
	}
	if strings.Join(c.AllowedHosts, ",") != "localhost,127.0.0.1,::1" || c.LockTimeout != "" || c.ConnectionString != "" {
		t.Fatalf("settings: %+v", c)
	}
}

func TestPrecedence(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, "monarch.json"), `{"dir":"fdir","table":"s.ftable","envFile":"f.env","urlEnv":"FURL","lockTimeout":"1s","allowedHosts":["db.example"]}`)

	fromFile := load(t, config.Options{WorkDir: root})
	if fromFile.ConfigFile != filepath.Join(root, "monarch.json") {
		t.Fatalf("ConfigFile = %q", fromFile.ConfigFile)
	}
	if fromFile.Dir != filepath.Join(root, "fdir") || fromFile.Table.String() != "s.ftable" ||
		fromFile.Table.Schema != "s" || fromFile.Table.Name != "ftable" ||
		fromFile.EnvFile != filepath.Join(root, "f.env") || fromFile.URLEnv != "FURL" ||
		fromFile.LockTimeout != "1s" || strings.Join(fromFile.AllowedHosts, ",") != "db.example" {
		t.Fatalf("file values not used: %+v", fromFile)
	}

	fromFlags := load(t, config.Options{WorkDir: root, Flags: config.Settings{
		Dir: "cdir", Table: "ctable", EnvFile: "c.env", URLEnv: "CURL", LockTimeout: "9s", AllowedHosts: []string{"x"},
	}})
	if fromFlags.Dir != filepath.Join(root, "cdir") || fromFlags.Table.String() != "ctable" ||
		fromFlags.EnvFile != filepath.Join(root, "c.env") || fromFlags.URLEnv != "CURL" ||
		fromFlags.LockTimeout != "9s" || strings.Join(fromFlags.AllowedHosts, ",") != "x" {
		t.Fatalf("flags not used: %+v", fromFlags)
	}
}

func TestConfigPathRelativeToJSON(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, "sub", "m.json"), `{"dir":"x","envFile":"e.env"}`)

	c := load(t, config.Options{WorkDir: root, ConfigPath: "sub/m.json"})
	if c.Dir != filepath.Join(root, "sub", "x") || c.EnvFile != filepath.Join(root, "sub", "e.env") {
		t.Fatalf("got dir=%q env=%q", c.Dir, c.EnvFile)
	}
	if c.ConfigFile != filepath.Join(root, "sub", "m.json") {
		t.Fatalf("ConfigFile = %q", c.ConfigFile)
	}

	// Flag paths resolve against the work dir even with --config.
	c = load(t, config.Options{WorkDir: root, ConfigPath: "sub/m.json", Flags: config.Settings{Dir: "y"}})
	if c.Dir != filepath.Join(root, "y") {
		t.Fatalf("flag dir = %q", c.Dir)
	}
}

func TestBOMConfig(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, "monarch.json"), "\xEF\xBB\xBF{\"dir\":\"bom\"}")
	c := load(t, config.Options{WorkDir: root})
	if c.Dir != filepath.Join(root, "bom") {
		t.Fatalf("dir = %q", c.Dir)
	}
}

func TestLoadErrors(t *testing.T) {
	tests := []struct {
		name     string
		json     string // "" means no file written
		opts     config.Options
		contains []string
	}{
		{"explicit missing", "", config.Options{ConfigPath: "nope.json"}, []string{"config file not found", "nope.json"}},
		{"unknown key", `{"foo":1}`, config.Options{}, []string{"monarch.json", `unknown key "foo"`}},
		{"dir wrong type", `{"dir":1}`, config.Options{}, []string{"monarch.json", `"dir" must be a non-empty string`}},
		{"dir empty", `{"dir":""}`, config.Options{}, []string{"monarch.json", `"dir" must be a non-empty string`}},
		{"hosts wrong type", `{"allowedHosts":"a"}`, config.Options{}, []string{"monarch.json", `"allowedHosts" must be an array of strings`}},
		{"hosts item type", `{"allowedHosts":["a",1]}`, config.Options{}, []string{"monarch.json", `"allowedHosts" must be an array of strings`}},
		{"bad table", `{"table":"1x"}`, config.Options{}, []string{"monarch.json", `invalid table name "1x"`}},
		{"invalid json", `{`, config.Options{}, []string{"monarch.json", "is not valid JSON"}},
		{"trailing data", `{} {}`, config.Options{}, []string{"monarch.json", "is not valid JSON"}},
		{"not an object", `[]`, config.Options{}, []string{"monarch.json", "expected a JSON object"}},
		{"null", `null`, config.Options{}, []string{"monarch.json", "expected a JSON object"}},
		{"url key", `{"url":"postgres://x"}`, config.Options{}, []string{"monarch.json", `unknown key "url"`}},
		{"lockTimeout type", `{"lockTimeout":5}`, config.Options{}, []string{"monarch.json", `"lockTimeout" must be a non-empty string`}},
		{"bad table flag", "", config.Options{Flags: config.Settings{Table: "a-b"}}, []string{"--table", "invalid table name"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			if tt.json != "" {
				write(t, filepath.Join(root, "monarch.json"), tt.json)
			}
			tt.opts.WorkDir = root
			tt.opts.LookupEnv = noEnv
			_, err := config.Load(tt.opts)
			if err == nil {
				t.Fatal("expected error")
			}
			if !errs.HasCode(err, errs.CodeConfigInvalid) {
				t.Fatalf("code: %v", err)
			}
			for _, s := range tt.contains {
				if !strings.Contains(err.Error(), s) {
					t.Fatalf("message %q missing %q", err.Error(), s)
				}
			}
		})
	}
}

func TestParseTableName(t *testing.T) {
	tests := []struct {
		in           string
		schema, name string
		ok           bool
	}{
		{"t", "", "t", true},
		{"monarch_migrations", "", "monarch_migrations", true},
		{"s.t", "s", "t", true},
		{"_a1._b2", "_a1", "_b2", true},
		{"", "", "", false},
		{"1x", "", "", false},
		{"a.b.c", "", "", false},
		{"a-b", "", "", false},
		{"a.", "", "", false},
		{".a", "", "", false},
		{"a b", "", "", false},
		{`"a"`, "", "", false},
	}
	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			got, err := config.ParseTableName(tt.in)
			if !tt.ok {
				if err == nil || !errs.HasCode(err, errs.CodeConfigInvalid) {
					t.Fatalf("want CONFIG_INVALID, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.Schema != tt.schema || got.Name != tt.name || got.String() != tt.in {
				t.Fatalf("got %+v (%s)", got, got.String())
			}
		})
	}
}

func TestConnectionString(t *testing.T) {
	root := t.TempDir()
	envFile := filepath.Join(root, ".env")
	write(t, envFile, "DATABASE_URL=postgres://file/db\nOTHER=1\n")

	t.Run("env beats file", func(t *testing.T) {
		got, err := config.LookupConnectionString("DATABASE_URL", envFile, envOf(map[string]string{"DATABASE_URL": "postgres://env/db"}))
		if err != nil || got != "postgres://env/db" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("empty env falls back to file", func(t *testing.T) {
		got, err := config.LookupConnectionString("DATABASE_URL", envFile, envOf(map[string]string{"DATABASE_URL": ""}))
		if err != nil || got != "postgres://file/db" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("from file", func(t *testing.T) {
		got, err := config.LookupConnectionString("DATABASE_URL", envFile, noEnv)
		if err != nil || got != "postgres://file/db" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("custom var not in file", func(t *testing.T) {
		got, err := config.LookupConnectionString("NOPE", envFile, noEnv)
		if err != nil || got != "" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("missing file", func(t *testing.T) {
		got, err := config.LookupConnectionString("DATABASE_URL", filepath.Join(root, "absent.env"), noEnv)
		if err != nil || got != "" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("directory", func(t *testing.T) {
		got, err := config.LookupConnectionString("DATABASE_URL", root, noEnv)
		if err != nil || got != "" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("BOM", func(t *testing.T) {
		p := filepath.Join(root, "bom.env")
		write(t, p, "\xEF\xBB\xBFDATABASE_URL=postgres://bom/db\n")
		got, err := config.LookupConnectionString("DATABASE_URL", p, noEnv)
		if err != nil || got != "postgres://bom/db" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
	t.Run("does not touch process env", func(t *testing.T) {
		const key = "MONARCH_TEST_ONLY_VAR"
		p := filepath.Join(root, "x.env")
		write(t, p, key+"=1\n")
		if _, err := config.LookupConnectionString(key, p, noEnv); err != nil {
			t.Fatal(err)
		}
		if _, ok := os.LookupEnv(key); ok {
			t.Fatal("process environment was modified")
		}
	})
}

func TestLoadConnectionString(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, ".env"), "DATABASE_URL=postgres://file/db\n")
	c := load(t, config.Options{WorkDir: root})
	if c.ConnectionString != "postgres://file/db" {
		t.Fatalf("got %q", c.ConnectionString)
	}
	c = load(t, config.Options{WorkDir: root, LookupEnv: envOf(map[string]string{"DATABASE_URL": "postgres://env/db"})})
	if c.ConnectionString != "postgres://env/db" {
		t.Fatalf("got %q", c.ConnectionString)
	}
}

func TestDisplayPath(t *testing.T) {
	root := t.TempDir()
	c := load(t, config.Options{WorkDir: root})
	outside := filepath.Join(filepath.Dir(root), "elsewhere", "f.txt")
	tests := []struct{ in, want string }{
		{root, "."},
		{filepath.Join(root, "db", "seed.sql"), "db/seed.sql"},
		{filepath.Join(root, "monarch.json"), "monarch.json"},
		{outside, outside},
	}
	for _, tt := range tests {
		if got := c.DisplayPath(tt.in); got != tt.want {
			t.Errorf("DisplayPath(%q) = %q, want %q", tt.in, got, tt.want)
		}
	}
}
