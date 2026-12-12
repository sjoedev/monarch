package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// db reset drops the database even while another session is connected to it.
func TestResetWithOtherSessionConnected(t *testing.T) {
	d := newDB(t)
	dir := project(t, map[string]string{"20260101000001-t.sql": "create table t (v text);\n"})
	seed := filepath.Join(dir, "db", "seed.sql")
	if err := os.WriteFile(seed, []byte("insert into t values ('a'), ('b');\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	other := connect(t, d.URL) // stays open during the reset
	_ = other

	var out, errOut syncBuffer
	code := runCLI(dir, d.URL, &out, &errOut, "db", "reset", "--yes")
	if code != 0 {
		t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, out.String(), errOut.String())
	}
	for _, want := range []string{"Dropped " + d.Name, "Created " + d.Name, "20260101000001-t applied ✅", "Seeded from db/seed.sql ✅"} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %q\nstdout: %s", want, out.String())
		}
	}
	if n := scalar(t, d.URL, "select count(*) from t"); n != "2" {
		t.Fatalf("seed rows = %s", n)
	}

	// without seed.sql
	if err := os.Remove(seed); err != nil {
		t.Fatal(err)
	}
	other2 := connect(t, d.URL)
	_ = other2
	out, errOut = syncBuffer{}, syncBuffer{}
	code = runCLI(dir, d.URL, &out, &errOut, "db", "reset", "--yes")
	if code != 0 || !strings.Contains(out.String(), "No seed file, skipping.") {
		t.Fatalf("exit %d\nstdout: %s\nstderr: %s", code, out.String(), errOut.String())
	}
	if n := scalar(t, d.URL, "select count(*) from t"); n != "0" {
		t.Fatalf("rows = %s", n)
	}
}
