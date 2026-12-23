package cli_test

import (
	"bytes"
	"context"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/sjoedev/monarch/internal/cli"
)

func run(t *testing.T, url, stdin string, args ...string) (code int, stdout, stderr string) {
	t.Helper()
	return runTTY(t, true, url, stdin, args...)
}

func runTTY(t *testing.T, tty bool, url, stdin string, args ...string) (code int, stdout, stderr string) {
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
		StdinIsTerminal: tty,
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

func TestHelpAlignment(t *testing.T) {
	code, stdout, stderr := run(t, "", "", "--help")
	if code != 0 {
		t.Fatalf("exit %d: %s", code, stderr)
	}
	entry := regexp.MustCompile(`^  (\S.*?) {2,}(\S.*)$`)
	col := -1 // one column shared by both sections
	for _, section := range []string{"Commands:", "Options:"} {
		lines := strings.Split(stdout, "\n")
		start := -1
		for i, l := range lines {
			if l == section {
				start = i + 1
				break
			}
		}
		if start < 0 {
			t.Fatalf("no %q section in:\n%s", section, stdout)
		}
		n := 0
		for _, l := range lines[start:] {
			if l == "" {
				break
			}
			m := entry.FindStringSubmatchIndex(l)
			if m == nil {
				t.Fatalf("%s line %q does not match entry pattern", section, l)
			}
			if col == -1 {
				col = m[4]
			} else if m[4] != col {
				t.Fatalf("%s line %q: description at column %d, want %d", section, l, m[4], col)
			}
			n++
		}
		if n == 0 {
			t.Fatalf("no entries under %q", section)
		}
	}
}

func TestDropAndResetNeedYesWithoutTerminal(t *testing.T) {
	const url = "postgres://u:p@localhost:1/app_dev"
	for _, sub := range []string{"drop", "reset"} {
		t.Run(sub, func(t *testing.T) {
			code, stdout, stderr := runTTY(t, false, url, "", "db", sub)
			if code != 1 {
				t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, stdout, stderr)
			}
			if !strings.Contains(stderr, "without confirmation: not running in a terminal. Pass --yes") {
				t.Fatalf("stderr: %q", stderr)
			}
			if strings.Contains(stderr, "could not connect") || strings.Contains(stdout, "Continue?") {
				t.Fatalf("stdout: %q stderr: %q", stdout, stderr)
			}
		})
	}
}

func TestDropAcceptsAffirmativeAnswers(t *testing.T) {
	const url = "postgres://u:p@localhost:1/app_dev"
	for _, answer := range []string{"y", "YES", "Yes"} {
		t.Run(answer, func(t *testing.T) {
			code, stdout, stderr := run(t, url, answer+"\n", "db", "drop")
			if code != 1 {
				t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, stdout, stderr)
			}
			if strings.Contains(stderr, "Aborted.") {
				t.Fatalf("aborted: %q", stderr)
			}
			if !strings.Contains(stderr, "could not connect to u@localhost:1/postgres") {
				t.Fatalf("stderr: %q", stderr)
			}
		})
	}
}

// A cancelled context means Ctrl-C was pressed: the exit code is 130 even
// when the command itself succeeded, as the README documents.
func TestInterruptExits130WhenCommandSucceeds(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	var out, errOut bytes.Buffer
	code := cli.Run([]string{"new", "interrupted"}, cli.Env{
		Stdout: &out, Stderr: &errOut,
		Dir: t.TempDir(),
		Ctx: ctx,
		Now: time.Now,
	})
	if code != 130 {
		t.Fatalf("exit %d, want 130\nstdout: %s\nstderr: %s", code, out.String(), errOut.String())
	}
	if !strings.Contains(errOut.String(), "error: interrupted") {
		t.Fatalf("stderr: %q", errOut.String())
	}
}
