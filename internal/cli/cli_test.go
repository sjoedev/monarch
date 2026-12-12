package cli_test

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/sjoedev/monarch/internal/cli"
)

func run(t *testing.T, url, stdin string, args ...string) (code int, stdout, stderr string) {
	t.Helper()
	var out, errOut bytes.Buffer
	code = cli.Run(args, cli.Env{
		Stdout: &out, Stderr: &errOut,
		Dir: t.TempDir(),
		LookupEnv: func(k string) (string, bool) {
			if k == "DATABASE_URL" {
				return url, true
			}
			return "", false
		},
		Now:             time.Now,
		Stdin:           strings.NewReader(stdin),
		StdinIsTerminal: true,
	})
	return code, out.String(), errOut.String()
}

func TestDropAndResetPromptThenAbort(t *testing.T) {
	const url = "postgres://u@localhost:5432/app"
	tests := []struct {
		args   []string
		prompt string
	}{
		{[]string{"db", "drop"}, "This will DROP app on localhost:5432. Continue? [y/N] "},
		{[]string{"db", "reset"}, "This will DROP and recreate app on localhost:5432. Continue? [y/N] "},
	}
	for _, tc := range tests {
		t.Run(tc.args[1], func(t *testing.T) {
			code, stdout, stderr := run(t, url, "n\n", tc.args...)
			if code != 1 {
				t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, stdout, stderr)
			}
			if !strings.Contains(stdout, tc.prompt) {
				t.Fatalf("prompt %q not shown\nstdout: %q\nstderr: %q", tc.prompt, stdout, stderr)
			}
			if !strings.Contains(stderr, "Aborted.") || strings.Contains(stderr, "error:") {
				t.Fatalf("stderr: %q", stderr)
			}
		})
	}
}

func TestHostCheckComesBeforePrompt(t *testing.T) {
	for _, sub := range []string{"drop", "reset"} {
		t.Run(sub, func(t *testing.T) {
			code, stdout, stderr := run(t, "postgres://u@db.example.invalid/app", "y\n", "db", sub)
			if code != 1 {
				t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, stdout, stderr)
			}
			if !strings.Contains(stderr, "db.example.invalid") || !strings.Contains(stderr, "pass --force") {
				t.Fatalf("stderr: %q", stderr)
			}
			if strings.Contains(stdout+stderr, "Continue?") {
				t.Fatalf("prompt shown: %q %q", stdout, stderr)
			}
		})
	}
}
