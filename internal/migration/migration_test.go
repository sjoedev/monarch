package migration_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sjoedev/monarch/internal/errs"
	"github.com/sjoedev/monarch/internal/migration"
)

func writeFile(t *testing.T, path string, b []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, b, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestParseFilename(t *testing.T) {
	tests := []struct {
		in   string
		want migration.Name
		ok   bool
	}{
		{"20261125143000.sql", migration.Name{ID: "20261125143000", Slug: "", Stem: "20261125143000"}, true},
		{"20261125143000-add-users.sql", migration.Name{ID: "20261125143000", Slug: "add-users", Stem: "20261125143000-add-users"}, true},
		{"20261125143000-a1-b2.sql", migration.Name{ID: "20261125143000", Slug: "a1-b2", Stem: "20261125143000-a1-b2"}, true},
		{"2026112514300.sql", migration.Name{}, false},
		{"202611251430000.sql", migration.Name{}, false},
		{"20261125143000-Add.sql", migration.Name{}, false},
		{"20261125143000-add_users.sql", migration.Name{}, false},
		{"20261125143000-add--users.sql", migration.Name{}, false},
		{"20261125143000-.sql", migration.Name{}, false},
		{"20261125143000-add-.sql", migration.Name{}, false},
		{"20261125143000.SQL", migration.Name{}, false},
		{"20261125143000-add.sql.bak", migration.Name{}, false},
		{"x20261125143000.sql", migration.Name{}, false},
		{"notes.sql", migration.Name{}, false},
		{"20261101120000-café.sql", migration.Name{}, false},
		{"20261101120000-a b.sql", migration.Name{}, false},
		{"create-users.sql", migration.Name{}, false},
	}
	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			got, ok := migration.ParseFilename(tt.in)
			if ok != tt.ok || got != tt.want {
				t.Fatalf("got (%+v, %v), want (%+v, %v)", got, ok, tt.want, tt.ok)
			}
		})
	}
}

func TestNormalizeAndChecksum(t *testing.T) {
	const want = "519a1e8e560bfe843fff05a0e39aa2ec638878f09a8897cd41d6801a7f543995"
	const bom = "\xEF\xBB\xBF"
	tests := []struct{ name, in string }{
		{"lf", "create table a (id int);\n"},
		{"crlf", "create table a (id int);\r\n"},
		{"cr", "create table a (id int);\r"},
		{"bom lf", bom + "create table a (id int);\n"},
		{"bom crlf", bom + "create table a (id int);\r\n"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			n := migration.Normalize([]byte(tt.in))
			if string(n) != "create table a (id int);\n" {
				t.Fatalf("normalized = %q", n)
			}
			if got := migration.Checksum(n); got != want {
				t.Fatalf("checksum = %s", got)
			}
		})
	}
	if got := string(migration.Normalize([]byte("a\r\nb\rc\n"))); got != "a\nb\nc\n" {
		t.Fatalf("mixed = %q", got)
	}
	// A BOM that is not at the start is content.
	if got := string(migration.Normalize([]byte("a" + bom))); got != "a"+bom {
		t.Fatalf("inner BOM = %q", got)
	}
}

func TestSlugify(t *testing.T) {
	tests := []struct {
		in, want string
		usage    bool
	}{
		{"", "", false},
		{"Add Users Table!", "add-users-table", false},
		{"  --Hello__World--  ", "hello-world", false},
		{"a1  b2", "a1-b2", false},
		{"already-slug", "already-slug", false},
		{"!!!", "", true},
		{"   ", "", true},
		{"日本語", "", true},
		{"v2.0 Release", "v2-0-release", false},
		{"café au lait", "caf-au-lait", false},
		{"---", "", true},
	}
	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			got, err := migration.Slugify(tt.in)
			if tt.usage {
				if !errs.HasCode(err, errs.CodeUsage) {
					t.Fatalf("want usage error, got %v", err)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Fatalf("got (%q, %v), want %q", got, err, tt.want)
			}
		})
	}
	_, err := migration.Slugify("!!!")
	if err == nil || !strings.Contains(err.Error(), `"!!!" has no letters or digits`) {
		t.Fatalf("message: %v", err)
	}
}

func TestHasNoTransactionDirective(t *testing.T) {
	tests := []struct {
		name, in string
		want     bool
	}{
		{"first line", "-- monarch:no-transaction\nselect 1;\n", true},
		{"after comments and blanks", "-- 2026\n\n-- note\n-- monarch:no-transaction\nselect 1;\n", true},
		{"padded", "  -- monarch:no-transaction  \nselect 1;\n", true},
		{"after sql", "select 1;\n-- monarch:no-transaction\n", false},
		{"absent", "-- hello\nselect 1;\n", false},
		{"empty", "", false},
		{"only directive no newline", "-- monarch:no-transaction", true},
		{"different text", "-- monarch:no-transaction please\n", false},
		{"no space after dashes", "--monarch:no-transaction\nselect 1;", false},
		{"uppercase", "-- MONARCH:no-transaction\nselect 1;", false},
		{"template explanation", "-- opt out with a line reading exactly:\n--   -- monarch:no-transaction\n", false},
		{"inside block", "/* x */\n-- monarch:no-transaction\n", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := migration.HasNoTransactionDirective([]byte(tt.in)); got != tt.want {
				t.Fatalf("got %v, want %v", got, tt.want)
			}
		})
	}
}

func TestDiscoverSortsAndReads(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "20260102000000-b.sql"), []byte("-- monarch:no-transaction\r\nselect 2;\r\n"))
	writeFile(t, filepath.Join(dir, "20260101000000.sql"), []byte("\xEF\xBB\xBFselect 1;\n"))
	writeFile(t, filepath.Join(dir, "README.md"), []byte("ignored"))
	if err := os.Mkdir(filepath.Join(dir, "20250101000000-dir.sql"), 0o755); err != nil {
		t.Fatal(err)
	}

	files, err := migration.Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 2 {
		t.Fatalf("got %d files: %+v", len(files), files)
	}
	if files[0].ID != "20260101000000" || files[1].ID != "20260102000000" || files[1].Slug != "b" {
		t.Fatalf("order: %+v", files)
	}
	if string(files[0].Text) != "select 1;\n" || files[0].NoTransaction || files[0].Path != filepath.Join(dir, "20260101000000.sql") {
		t.Fatalf("file 0: %+v", files[0])
	}
	if string(files[1].Text) != "-- monarch:no-transaction\nselect 2;\n" || !files[1].NoTransaction {
		t.Fatalf("file 1: %+v", files[1])
	}
	if files[0].Checksum != migration.Checksum(files[0].Text) {
		t.Fatal("checksum mismatch")
	}
}

func TestDiscoverMissingDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "nope")
	_, err := migration.Discover(dir)
	if !errs.HasCode(err, errs.CodeMigrationDirMissing) {
		t.Fatalf("got %v", err)
	}
	if !strings.Contains(err.Error(), dir) {
		t.Fatalf("message lacks dir: %v", err)
	}

	// A file in place of the directory counts as missing too.
	f := filepath.Join(t.TempDir(), "file")
	writeFile(t, f, nil)
	if _, err := migration.Discover(f); !errs.HasCode(err, errs.CodeMigrationDirMissing) {
		t.Fatalf("got %v", err)
	}
}

func TestDiscoverReportsAllProblemsTogether(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "badname.sql"), []byte("select 1;"))
	writeFile(t, filepath.Join(dir, "20260101000000-a.sql"), []byte("select 1;"))
	writeFile(t, filepath.Join(dir, "20260101000000-b.sql"), []byte("select 2;"))
	writeFile(t, filepath.Join(dir, "20260102000000-bin.sql"), []byte{'s', 0xff, 0xfe, ';'})

	files, err := migration.Discover(dir)
	if err == nil {
		t.Fatalf("expected error, got files %+v", files)
	}
	for _, code := range []errs.Code{errs.CodeBadFilename, errs.CodeDuplicateID, errs.CodeInvalidEncoding} {
		if !errs.HasCode(err, code) {
			t.Errorf("missing code %s in %v", code, err)
		}
	}
	for _, s := range []string{
		"bad migration filename: badname.sql",
		"duplicate migration ID 20260101000000: 20260101000000-a.sql and 20260101000000-b.sql.",
		"20260102000000-bin.sql is not valid UTF-8.",
	} {
		if !strings.Contains(err.Error(), s) {
			t.Errorf("message %q missing %q", err.Error(), s)
		}
	}
}

func TestDiscoverSingleProblem(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "x.sql"), nil)
	_, err := migration.Discover(dir)
	if !errs.HasCode(err, errs.CodeBadFilename) {
		t.Fatalf("got %v", err)
	}
}

func TestIDAndTemplate(t *testing.T) {
	loc := time.FixedZone("x", 2*3600)
	if got := migration.ID(time.Date(2026, 11, 25, 16, 30, 5, 0, loc)); got != "20261125143005" {
		t.Fatalf("ID = %s", got)
	}
	if got := migration.Template("20261125143005", ""); got != "-- 20261125143005\n\n" {
		t.Fatalf("template = %q", got)
	}
	if got := migration.Template("20261125143005", "add-users"); got != "-- 20261125143005-add-users\n\n" {
		t.Fatalf("template = %q", got)
	}
}

func TestCreate(t *testing.T) {
	now := time.Date(2026, 11, 25, 14, 30, 0, 999, time.UTC)
	dir := filepath.Join(t.TempDir(), "db", "migrations")

	c, err := migration.Create(dir, "Add Users", now)
	if err != nil {
		t.Fatal(err)
	}
	if c.ID != "20261125143000" || c.Slug != "add-users" || c.Stem != "20261125143000-add-users" ||
		c.Path != filepath.Join(dir, "20261125143000-add-users.sql") {
		t.Fatalf("created: %+v", c)
	}
	b, err := os.ReadFile(c.Path)
	if err != nil || string(b) != "-- 20261125143000-add-users\n\n" {
		t.Fatalf("content %q, %v", b, err)
	}

	c, err = migration.Create(dir, "", now.Add(-time.Hour))
	if err != nil || c.Stem != "20261125133000" {
		t.Fatalf("unnamed: %+v, %v", c, err)
	}
	b, _ = os.ReadFile(c.Path)
	if string(b) != "-- 20261125133000\n\n" {
		t.Fatalf("content %q", b)
	}
}

func TestCreateSkipsTakenIDsAndNeverOverwrites(t *testing.T) {
	dir := t.TempDir()
	base := time.Date(2026, 11, 25, 14, 59, 58, 0, time.UTC)
	writeFile(t, filepath.Join(dir, "20261125145958-x.sql"), []byte("keep1"))
	writeFile(t, filepath.Join(dir, "20261125145959.sql"), []byte("keep2"))
	// A badly named file still reserves its ID.
	writeFile(t, filepath.Join(dir, "20261125150000-Bad_Name.sql"), []byte("keep3"))

	c, err := migration.Create(dir, "y", base)
	if err != nil {
		t.Fatal(err)
	}
	if c.ID != "20261125150001" {
		t.Fatalf("ID = %s", c.ID)
	}
	for name, want := range map[string]string{
		"20261125145958-x.sql": "keep1", "20261125145959.sql": "keep2", "20261125150000-Bad_Name.sql": "keep3",
	} {
		b, _ := os.ReadFile(filepath.Join(dir, name))
		if string(b) != want {
			t.Errorf("%s overwritten: %q", name, b)
		}
	}
}

func TestCreateUsageErrorBeforeTouchingDisk(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "migrations")
	_, err := migration.Create(dir, "!!!", time.Now())
	if !errs.HasCode(err, errs.CodeUsage) {
		t.Fatalf("got %v", err)
	}
	if _, statErr := os.Stat(dir); !os.IsNotExist(statErr) {
		t.Fatalf("directory was created: %v", statErr)
	}
}

func TestScaffold(t *testing.T) {
	root := t.TempDir()
	migrations := filepath.Join(root, "db", "migrations")
	seed := filepath.Join(root, "db", "seed.sql")
	cfg := filepath.Join(root, "monarch.json")

	res, err := migration.Scaffold(migrations, seed, cfg)
	if err != nil {
		t.Fatal(err)
	}
	want := []migration.ScaffoldResult{{Path: migrations, Created: true}, {Path: seed, Created: true}, {Path: cfg, Created: true}}
	if len(res) != len(want) {
		t.Fatalf("results: %+v", res)
	}
	for i := range want {
		if res[i] != want[i] {
			t.Errorf("result %d = %+v, want %+v", i, res[i], want[i])
		}
	}
	if b, _ := os.ReadFile(cfg); string(b) != "{}\n" {
		t.Fatalf("config = %q", b)
	}
	if b, err := os.ReadFile(seed); err != nil || len(b) != 0 {
		t.Fatalf("seed = %q, %v", b, err)
	}

	writeFile(t, seed, []byte("insert into t values (1);\n"))
	res, err = migration.Scaffold(migrations, seed, cfg)
	if err != nil {
		t.Fatal(err)
	}
	if len(res) != 3 {
		t.Fatalf("results: %+v", res)
	}
	for _, r := range res {
		if r.Created {
			t.Errorf("%s reported Created on second run", r.Path)
		}
	}
	if b, _ := os.ReadFile(seed); string(b) != "insert into t values (1);\n" {
		t.Fatalf("seed modified: %q", b)
	}
}

func TestScaffoldOptionalFiles(t *testing.T) {
	root := t.TempDir()
	migrations := filepath.Join(root, "m")
	res, err := migration.Scaffold(migrations, "", "")
	if err != nil || len(res) != 1 || res[0].Path != migrations || !res[0].Created {
		t.Fatalf("got %+v, %v", res, err)
	}
	if _, err := os.Stat(filepath.Join(root, "monarch.json")); !os.IsNotExist(err) {
		t.Fatal("config created unexpectedly")
	}
}

func TestChecksumEmptyAndFormat(t *testing.T) {
	const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	if got := migration.Checksum(nil); got != empty {
		t.Fatalf("empty checksum = %s", got)
	}
	got := migration.Checksum([]byte("anything"))
	if len(got) != 64 || strings.Trim(got, "0123456789abcdef") != "" {
		t.Fatalf("checksum not 64 lowercase hex chars: %q", got)
	}
}

func TestDiscoverIgnoresSubfoldersAndNonSQL(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "20260102000000-top.sql"), []byte("select 1;\n"))
	writeFile(t, filepath.Join(dir, "old", "20260101000000-x.sql"), []byte("select 0;\n"))
	writeFile(t, filepath.Join(dir, ".gitkeep"), nil)
	files, err := migration.Discover(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].ID != "20260102000000" {
		t.Fatalf("files: %+v", files)
	}
}
