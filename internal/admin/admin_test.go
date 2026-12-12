package admin_test

import (
	"strings"
	"testing"

	"github.com/sjoedev/monarch/internal/admin"
	"github.com/sjoedev/monarch/internal/app"
	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/errs"
)

func TestHostAllowed(t *testing.T) {
	defaults := app.DefaultAllowedHosts()
	tests := []struct {
		name    string
		host    string
		allowed []string
		want    bool
	}{
		{"empty host", "", nil, true},
		{"unix socket", "/var/run/postgresql", nil, true},
		{"localhost", "localhost", defaults, true},
		{"LOCALHOST", "LOCALHOST", defaults, true},
		{"127.0.0.1", "127.0.0.1", defaults, true},
		{"remote", "db.example.com", defaults, false},
		{"::1", "::1", defaults, true},
		{"[::1]", "[::1]", defaults, true},
		{"long form ::1", "0:0:0:0:0:0:0:1", defaults, true},
		{"::2", "::2", defaults, false},
		{"localhost subdomain", "localhost.example.com", defaults, false},
		{"wildcard", "*", defaults, false},
		{"127.0.0.2", "127.0.0.2", defaults, false},
		{"custom list", "db.example.com", []string{"db.example.com"}, true},
		{"custom list case", "DB.Example.com", []string{"db.example.com"}, true},
		{"custom list excludes defaults", "localhost", []string{"db.example.com"}, false},
		{"bracketed entry", "::1", []string{"[::1]"}, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := admin.HostAllowed(tc.host, tc.allowed); got != tc.want {
				t.Fatalf("HostAllowed(%q, %v) = %v, want %v", tc.host, tc.allowed, got, tc.want)
			}
		})
	}
}

func cfgFor(conn string, allowed ...string) *config.Config {
	if allowed == nil {
		allowed = app.DefaultAllowedHosts()
	}
	return &config.Config{ConnectionString: conn, AllowedHosts: allowed, ConfigFile: "/work/" + app.ConfigFile}
}

func clearPGEnv(t *testing.T) {
	t.Helper()
	for _, k := range []string{"PGHOST", "PGPORT", "PGUSER", "PGDATABASE", "PGPASSWORD", "PGSERVICE", "PGSERVICEFILE"} {
		t.Setenv(k, "")
	}
}

func wantCode(t *testing.T, err error, code errs.Code) {
	t.Helper()
	if err == nil {
		t.Fatalf("want error %s, got nil", code)
	}
	if !errs.HasCode(err, code) {
		t.Fatalf("want error code %s, got %q", code, err)
	}
}

func TestCheckHosts(t *testing.T) {
	clearPGEnv(t)
	opts := admin.CheckOptions{Command: "db create"}

	t.Run("allowed", func(t *testing.T) {
		tg, err := admin.Check(cfgFor("postgres://u@localhost:5433/app"), opts)
		if err != nil {
			t.Fatal(err)
		}
		if tg.Database != "app" || tg.Host != "localhost" || tg.Port != 5433 || tg.Config == nil {
			t.Fatalf("target = %+v", tg)
		}
	})
	t.Run("not allowed message", func(t *testing.T) {
		_, err := admin.Check(cfgFor("postgres://u@db.example.com/app"), opts)
		wantCode(t, err, errs.CodeHostNotAllowed)
		want := "Refusing to run `db create` against db.example.com: host is not in\n" +
			"allowedHosts (localhost, 127.0.0.1, ::1). db commands are for local\n" +
			"databases. Add the host to allowedHosts in monarch.json, or pass --force."
		if err.Error() != want {
			t.Fatalf("message:\n%s\nwant:\n%s", err, want)
		}
	})
	t.Run("one of several not allowed", func(t *testing.T) {
		_, err := admin.Check(cfgFor("postgres://u@localhost,db.example.com/app"), opts)
		wantCode(t, err, errs.CodeHostNotAllowed)
		if !strings.Contains(err.Error(), "against db.example.com:") {
			t.Fatalf("message does not name the host: %s", err)
		}
	})
	t.Run("host query parameter not allowed", func(t *testing.T) {
		_, err := admin.Check(cfgFor("postgres://u@localhost/d?host=prod.example.com"), opts)
		wantCode(t, err, errs.CodeHostNotAllowed)
		if !strings.Contains(err.Error(), "prod.example.com") {
			t.Fatalf("message does not name the host: %s", err)
		}
	})
	t.Run("empty host url", func(t *testing.T) {
		if _, err := admin.Check(cfgFor("postgres:///d"), opts); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("all of several allowed", func(t *testing.T) {
		if _, err := admin.Check(cfgFor("postgres://u@localhost,127.0.0.1/app"), opts); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("custom allowed hosts", func(t *testing.T) {
		if _, err := admin.Check(cfgFor("postgres://u@db.example.com/app", "db.example.com"), opts); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("socket", func(t *testing.T) {
		if _, err := admin.Check(cfgFor("host=/tmp user=u dbname=app"), opts); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("PGHOST", func(t *testing.T) {
		t.Setenv("PGHOST", "db.example.com")
		_, err := admin.Check(cfgFor("dbname=app user=u"), opts)
		wantCode(t, err, errs.CodeHostNotAllowed)
		if !strings.Contains(err.Error(), "db.example.com") {
			t.Fatalf("message: %s", err)
		}
		t.Setenv("PGHOST", "localhost")
		if _, err := admin.Check(cfgFor("dbname=app user=u"), opts); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("force skips host check", func(t *testing.T) {
		o := opts
		o.Force = true
		if _, err := admin.Check(cfgFor("postgres://u@db.example.com/app"), o); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("missing url", func(t *testing.T) {
		_, err := admin.Check(cfgFor(""), opts)
		wantCode(t, err, errs.CodeURLMissing)
	})
	t.Run("invalid url", func(t *testing.T) {
		_, err := admin.Check(cfgFor("postgres://u@localhost:notaport/app"), opts)
		wantCode(t, err, errs.CodeURLInvalid)
	})
	t.Run("database defaults to user", func(t *testing.T) {
		tg, err := admin.Check(cfgFor("postgres://alice@localhost"), opts)
		if err != nil {
			t.Fatal(err)
		}
		if tg.Database != "alice" {
			t.Fatalf("Database = %q, want alice", tg.Database)
		}
	})
}

func TestCheckProtectedDatabases(t *testing.T) {
	clearPGEnv(t)
	for _, name := range []string{"postgres", "template0", "template1"} {
		t.Run(name, func(t *testing.T) {
			conn := "postgres://u@localhost/" + name
			for _, force := range []bool{false, true} {
				_, err := admin.Check(cfgFor(conn), admin.CheckOptions{Command: "db drop", Destructive: true, Force: force})
				wantCode(t, err, errs.CodeProtectedDatabase)
				want := "Refusing to run `db drop` against " + name + ": it is a system database."
				if err.Error() != want {
					t.Fatalf("message = %q, want %q", err, want)
				}
			}
			if _, err := admin.Check(cfgFor(conn), admin.CheckOptions{Command: "db create"}); err != nil {
				t.Fatalf("non-destructive: %v", err)
			}
		})
	}
	t.Run("user name as database", func(t *testing.T) {
		_, err := admin.Check(cfgFor("postgres://postgres@localhost"), admin.CheckOptions{Command: "db drop", Destructive: true})
		wantCode(t, err, errs.CodeProtectedDatabase)
	})
}

func TestConfirm(t *testing.T) {
	const question = "This will DROP app on localhost:5432."
	tests := []struct {
		name  string
		input string
		want  errs.Code // "" = success
	}{
		{"n", "n\n", errs.CodeAborted},
		{"y", "y\n", ""},
		{"YES", "YES\n", ""},
		{"yes padded", "  Yes \n", ""},
		{"empty", "\n", errs.CodeAborted},
		{"eof", "", errs.CodeAborted},
		{"other", "sure\n", errs.CodeAborted},
		{"y without newline", "y", ""},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var out strings.Builder
			err := admin.Confirm(strings.NewReader(tc.input), &out, true, false, question, "drop", "app")
			if tc.want == "" {
				if err != nil {
					t.Fatal(err)
				}
			} else {
				wantCode(t, err, tc.want)
				if err.Error() != "Aborted." {
					t.Fatalf("message = %q", err)
				}
			}
			if out.String() != question+" Continue? [y/N] " {
				t.Fatalf("prompt = %q", out.String())
			}
		})
	}

	t.Run("no terminal", func(t *testing.T) {
		var out strings.Builder
		err := admin.Confirm(strings.NewReader("y\n"), &out, false, false, question, "drop", "app")
		wantCode(t, err, errs.CodeNotConfirmed)
		want := "Refusing to drop app without confirmation: not running in a terminal. Pass --yes to continue."
		if err.Error() != want {
			t.Fatalf("message = %q", err)
		}
		if out.Len() != 0 {
			t.Fatalf("prompt written: %q", out.String())
		}
	})
	t.Run("no terminal reset", func(t *testing.T) {
		err := admin.Confirm(strings.NewReader(""), &strings.Builder{}, false, false, question, "reset", "app")
		wantCode(t, err, errs.CodeNotConfirmed)
		if !strings.Contains(err.Error(), "Refusing to reset app") {
			t.Fatalf("message = %q", err)
		}
	})
	t.Run("yes skips", func(t *testing.T) {
		in := strings.NewReader("n\n")
		var out strings.Builder
		if err := admin.Confirm(in, &out, false, true, question, "drop", "app"); err != nil {
			t.Fatal(err)
		}
		if err := admin.Confirm(in, &out, true, true, question, "drop", "app"); err != nil {
			t.Fatal(err)
		}
		if out.Len() != 0 || in.Len() != 2 {
			t.Fatalf("yes should not read or write: out=%q unread=%d", out.String(), in.Len())
		}
	})
}
