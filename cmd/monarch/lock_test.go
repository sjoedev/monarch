package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/sjoedev/monarch/internal/cli"
	"github.com/sjoedev/monarch/internal/db"
)

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// project writes a working directory with the given migrations.
func project(t *testing.T, files map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "db", "migrations"), 0o755); err != nil {
		t.Fatal(err)
	}
	for name, text := range files {
		if err := os.WriteFile(filepath.Join(dir, "db", "migrations", name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func newDB(t *testing.T) *testDB {
	t.Helper()
	if adminURL() == "" {
		t.Skip(adminURLEnv + " is not set")
	}
	d, drop, err := createTestDB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(drop)
	return d
}

func connect(t *testing.T, url string) *pgx.Conn {
	t.Helper()
	ctx := context.Background()
	c, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(ctx) })
	return c
}

func runCLI(dir, url string, out, errOut *syncBuffer, args ...string) int {
	return cli.Run(args, cli.Env{
		Stdout: out, Stderr: errOut, Dir: dir,
		LookupEnv: func(k string) (string, bool) {
			if k == "DATABASE_URL" {
				return url, true
			}
			return "", false
		},
		Now: time.Now,
	})
}

func scalar(t *testing.T, url, q string) string {
	t.Helper()
	out, err := runSQL(context.Background(), url, q)
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(out)
}

// lockTimeout limits a migration statement that is blocked by another session's lock.
func TestLockTimeoutStopsBlockedStatement(t *testing.T) {
	d := newDB(t)
	ctx := context.Background()
	scalar(t, d.URL, "create table locked_t (id int)")
	dir := project(t, map[string]string{"20260101000001-read.sql": "select * from locked_t;\n"})

	holder := connect(t, d.URL)
	if _, err := holder.Exec(ctx, "begin; lock table locked_t in access exclusive mode"); err != nil {
		t.Fatal(err)
	}
	defer holder.Exec(ctx, "rollback")

	var out, errOut syncBuffer
	start := time.Now()
	code := runCLI(dir, d.URL, &out, &errOut, "up", "--lock-timeout", "300ms")
	if code != 1 {
		t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, out.String(), errOut.String())
	}
	if time.Since(start) > 10*time.Second {
		t.Fatalf("took %v", time.Since(start))
	}
	if !strings.Contains(out.String(), "20260101000001-read ERROR ❌") || !strings.Contains(errOut.String(), "55P03") {
		t.Fatalf("stdout: %s\nstderr: %s", out.String(), errOut.String())
	}
	if n := scalar(t, d.URL, "select count(*) from monarch_migrations"); n != "0" {
		t.Fatalf("rows recorded: %s", n)
	}
}

// lockTimeout does not limit the wait for the advisory lock.
func TestLockTimeoutDoesNotLimitAdvisoryLockWait(t *testing.T) {
	d := newDB(t)
	ctx := context.Background()
	dir := project(t, map[string]string{"20260101000001-t.sql": "create table t (id int);\n"})

	holder := connect(t, d.URL)
	if _, err := holder.Exec(ctx, "select pg_advisory_lock($1)", db.LockKey("public.monarch_migrations")); err != nil {
		t.Fatal(err)
	}

	var out, errOut syncBuffer
	done := make(chan int, 1)
	go func() { done <- runCLI(dir, d.URL, &out, &errOut, "up", "--lock-timeout", "300ms") }()

	select {
	case code := <-done:
		t.Fatalf("up finished while the advisory lock was held (exit %d)\nstdout: %s\nstderr: %s", code, out.String(), errOut.String())
	case <-time.After(1500 * time.Millisecond): // well past the 300ms timeout
	}
	if _, err := holder.Exec(ctx, "select pg_advisory_unlock($1)", db.LockKey("public.monarch_migrations")); err != nil {
		t.Fatal(err)
	}
	select {
	case code := <-done:
		if code != 0 {
			t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, out.String(), errOut.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatal("up did not finish after the lock was released")
	}
	all := out.String() + errOut.String()
	if !strings.Contains(all, "Waiting for another Monarch process to finish...") || !strings.Contains(all, "20260101000001-t applied ✅") {
		t.Fatalf("output: %s", all)
	}
}

// Ctrl-C cancels the running statement, closes the connection and exits 130.
func TestInterruptExits130(t *testing.T) {
	d := newDB(t)
	bin := filepath.Join(t.TempDir(), "monarch")
	if b, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, b)
	}
	dir := project(t, map[string]string{"20260101000001-slow.sql": "select pg_sleep(60);\n"})

	cmd := exec.Command(bin, "up")
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "DATABASE_URL="+d.URL)
	var out, errOut syncBuffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	// wait until the statement is running
	deadline := time.Now().Add(15 * time.Second)
	for scalar(t, d.URL, "select count(*) from pg_stat_activity where query like 'select pg_sleep(60)%' and pid <> pg_backend_pid()") == "0" {
		if time.Now().After(deadline) {
			_ = cmd.Process.Kill()
			t.Fatalf("migration never started\nstdout: %s\nstderr: %s", out.String(), errOut.String())
		}
		time.Sleep(100 * time.Millisecond)
	}
	if err := cmd.Process.Signal(syscall.SIGINT); err != nil {
		t.Fatal(err)
	}
	waited := make(chan error, 1)
	go func() { waited <- cmd.Wait() }()
	select {
	case err := <-waited:
		var ee *exec.ExitError
		if !errors.As(err, &ee) || ee.ExitCode() != 130 {
			t.Fatalf("exit = %v\nstdout: %s\nstderr: %s", err, out.String(), errOut.String())
		}
	case <-time.After(15 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatal("did not exit after SIGINT")
	}
	if n := scalar(t, d.URL, "select count(*) from monarch_migrations"); n != "0" {
		t.Fatalf("rows recorded: %s", n)
	}
	// the backend goes away
	for i := 0; ; i++ {
		if scalar(t, d.URL, "select count(*) from pg_stat_activity where query like 'select pg_sleep(60)%' and pid <> pg_backend_pid()") == "0" {
			break
		}
		if i > 50 {
			t.Fatal("statement still running on the server")
		}
		time.Sleep(100 * time.Millisecond)
	}
}
