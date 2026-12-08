package main

import (
	"bytes"
	"os"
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
		},
	})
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
	var want int
	switch args[0] {
	case "0":
		want = 0
	case "1":
		want = 1
	case "2":
		want = 2
	default:
		ts.Fatalf("monarch-exit: unsupported exit code %q", args[0])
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
