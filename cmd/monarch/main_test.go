package main

import (
	"bytes"
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/rogpeppe/go-internal/testscript"
	"github.com/sjoedev/monarch/internal/cli"
)

func TestMain(m *testing.M) {
	testscript.Main(m, map[string]func(){
		"monarch": func() { os.Exit(run()) },
	})
}

func TestScripts(t *testing.T) {
	testscript.Run(t, testscript.Params{
		Dir: "../../testdata/script",
		Cmds: map[string]func(ts *testscript.TestScript, neg bool, args []string){
			"monarch-exit": cmdMonarchExit,
			"sql":          cmdSQL,
		},
		Condition: func(cond string) (bool, error) {
			if cond == "db" {
				return adminURL() != "", nil
			}
			return false, nil
		},
		Setup: setupDatabase,
	})
}

// setupDatabase gives each script its own throwaway database when
// MONARCH_TEST_DATABASE_URL is set. It exports DATABASE_URL (the script's
// database) and TEST_* helpers, and drops the database when the script ends.
func setupDatabase(env *testscript.Env) error {
	if adminURL() == "" {
		return nil
	}
	db, drop, err := createTestDB()
	if err != nil {
		return err
	}
	env.Defer(drop)
	u, err := url.Parse(db.URL)
	if err != nil {
		return err
	}
	pw, _ := u.User.Password()
	bad := *u
	bad.User = url.UserPassword(u.User.Username(), "wr0ngpassw0rd")
	unreachable := *u
	unreachable.Host = "127.0.0.1:1"
	env.Setenv("DATABASE_URL", db.URL)
	env.Setenv("TEST_DB_URL", db.URL)
	env.Setenv("TEST_DB_HOST", u.Hostname())
	env.Setenv("TEST_DB_PORT", u.Port())
	env.Setenv("TEST_DB_USER", u.User.Username())
	env.Setenv("TEST_DB_PASSWORD", pw)
	env.Setenv("TEST_DB_NAME", db.Name)
	env.Setenv("TEST_DB_KV", "host="+u.Hostname()+" port="+u.Port()+" user="+u.User.Username()+
		" password="+pw+" dbname="+db.Name)
	// $WORK/.dotenv.tmpl is a ready-made dotenv file: `cp $WORK/.dotenv.tmpl .env`.
	if err := os.WriteFile(filepath.Join(env.WorkDir, ".dotenv.tmpl"), []byte("DATABASE_URL="+db.URL+"\n"), 0o644); err != nil {
		return err
	}
	env.Setenv("TEST_BAD_PASSWORD", "wr0ngpassw0rd")
	env.Setenv("TEST_BAD_URL", bad.String())
	env.Setenv("TEST_UNREACHABLE_URL", unreachable.String())
	return nil
}

// cmdSQL runs `sql <query>` against the script's database ($TEST_DB_URL) and
// prints every result row, tab-separated, to stdout. With `!` the query must fail.
func cmdSQL(ts *testscript.TestScript, neg bool, args []string) {
	if len(args) != 1 {
		ts.Fatalf("usage: sql <query>")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	out, err := runSQL(ctx, ts.Getenv("TEST_DB_URL"), args[0])
	if neg {
		if err == nil {
			ts.Fatalf("sql unexpectedly succeeded")
		}
		_, _ = ts.Stderr().Write([]byte(err.Error() + "\n"))
		return
	}
	if err != nil {
		ts.Fatalf("sql: %v", err)
	}
	_, _ = ts.Stdout().Write([]byte(out))
}

// cmdMonarchExit runs `monarch-exit <code> <args...>`: it runs the CLI in
// process, makes its output visible to later stdout/stderr assertions, and
// fails unless the exit code is exactly <code>.
func cmdMonarchExit(ts *testscript.TestScript, neg bool, args []string) {
	if neg {
		ts.Fatalf("monarch-exit does not support !")
	}
	if len(args) < 1 {
		ts.Fatalf("usage: monarch-exit <code> <args...>")
	}
	want, err := strconv.Atoi(args[0])
	if err != nil {
		ts.Fatalf("monarch-exit: bad exit code %q", args[0])
	}
	var out, errOut bytes.Buffer
	code := cli.Run(args[1:], cli.Env{
		Stdout:    &out,
		Stderr:    &errOut,
		Dir:       ts.MkAbs("."),
		LookupEnv: func(k string) (string, bool) { v := ts.Getenv(k); return v, v != "" },
		Now:       time.Now,
	})
	_, _ = ts.Stdout().Write(out.Bytes())
	_, _ = ts.Stderr().Write(errOut.Bytes())
	if code != want {
		ts.Fatalf("exit code %d, want %d", code, want)
	}
}
