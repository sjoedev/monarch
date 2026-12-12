package db_test

import (
	"context"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/sjoedev/monarch/internal/db"
	"github.com/sjoedev/monarch/internal/errs"
)

func TestLineColumn(t *testing.T) {
	cases := []struct {
		name      string
		text      string
		pos       int
		line, col int
	}{
		{"start", "select 1;", 1, 1, 1},
		{"middle", "select 1;", 8, 1, 8},
		{"second line", "a\nbcd", 4, 2, 2},
		{"third line start", "a\nb\ncd", 5, 3, 1},
		{"e acute counts as one char", "select 'é', x;", 13, 1, 13},
		{"emoji is one char", "select '😀😀', x;", 14, 1, 14},
		{"multibyte on earlier line", "-- é😀\nselect x;", 12, 2, 6},
		{"one past the end", "ab\ncd", 6, 2, 3},
		{"tab is one column", "\t\tbad", 3, 1, 3},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			l, col := db.LineColumn(c.text, c.pos)
			if l != c.line || col != c.col {
				t.Fatalf("LineColumn(%q, %d) = %d,%d want %d,%d", c.text, c.pos, l, col, c.line, c.col)
			}
		})
	}
}

func TestFormatSQLErrorBasic(t *testing.T) {
	text := "select 1;\nselect nope;\n"
	e := &pgconn.PgError{Message: `column "nope" does not exist`, Code: "42703", Position: 18}
	got := db.FormatSQLError(e, text, "db/migrations/20260101000000-x.sql")
	want := strings.Join([]string{
		`column "nope" does not exist [42703]`,
		"  at db/migrations/20260101000000-x.sql:2:8",
		"",
		"  2 | select nope;",
		"    |        ^",
	}, "\n")
	if got != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
}

func TestFormatSQLErrorMultibyte(t *testing.T) {
	text := "-- é 😀\nselect 'é😀', nope;\n"
	// "-- é 😀\n" is 7 runes; "select 'é😀', " is 13 runes; nope at col 14, position 7+14 = 21.
	e := &pgconn.PgError{Message: "boom", Code: "42703", Position: 21}
	got := db.FormatSQLError(e, text, "f.sql")
	if !strings.Contains(got, "  at f.sql:2:14\n") {
		t.Fatalf("location wrong:\n%s", got)
	}
	lines := strings.Split(got, "\n")
	if lines[3] != "  2 | select 'é😀', nope;" {
		t.Fatalf("source line: %q", lines[3])
	}
	if lines[4] != "    | "+strings.Repeat(" ", 13)+"^" {
		t.Fatalf("caret line: %q", lines[4])
	}
}

func TestFormatSQLErrorTabAlignment(t *testing.T) {
	text := "\tselect\tnope;\n"
	e := &pgconn.PgError{Message: "boom", Code: "42703", Position: 9}
	got := db.FormatSQLError(e, text, "f.sql")
	lines := strings.Split(got, "\n")
	if !strings.HasPrefix(lines[0], "boom [42703]") || lines[1] != "  at f.sql:1:9" {
		t.Fatalf("header:\n%s", got)
	}
	if lines[3] != "  1 | \tselect\tnope;" {
		t.Fatalf("source: %q", lines[3])
	}
	if lines[4] != "    | \t      \t^" {
		t.Fatalf("caret: %q", lines[4])
	}
}

func TestFormatSQLErrorExtras(t *testing.T) {
	e := &pgconn.PgError{
		Message: "bad", Code: "XX000", Position: 1, Detail: "the detail", Hint: "the hint",
		InternalQuery: "select internal()", InternalPosition: 8,
	}
	got := db.FormatSQLError(e, "x", "f.sql")
	for _, s := range []string{"detail: the detail", "hint: the hint", "context: select internal() (position 8)"} {
		if !strings.Contains(got, "\n"+s) {
			t.Errorf("missing %q in:\n%s", s, got)
		}
	}
	e.InternalPosition = 0
	got = db.FormatSQLError(e, "x", "f.sql")
	if !strings.Contains(got, "\ncontext: select internal()") || strings.Contains(got, "(position") {
		t.Errorf("context without position:\n%s", got)
	}
}

func TestFormatSQLErrorNoPosition(t *testing.T) {
	got := db.FormatSQLError(&pgconn.PgError{Message: "oops", Code: "P0001", Detail: "d"}, "select 1", "f.sql")
	if got != "oops [P0001]\ndetail: d" {
		t.Fatalf("got %q", got)
	}
	got = db.FormatSQLError(&pgconn.PgError{Message: "oops", Code: "P0001", Position: 1}, "select 1", "")
	if strings.Contains(got, "at ") || strings.Contains(got, "|") {
		t.Fatalf("no file should mean no location: %q", got)
	}
}

func TestLockKey(t *testing.T) {
	a := db.LockKey("public.monarch_migrations")
	if a != db.LockKey("public.monarch_migrations") {
		t.Fatal("not stable")
	}
	if a == db.LockKey("public.other") || a == db.LockKey("app.monarch_migrations") {
		t.Fatal("not distinct")
	}
	// first 8 bytes big-endian of sha256("monarch:public.monarch_migrations"); pinned so the key never drifts.
	if a != 5025660831349446641 {
		t.Fatalf("key = %d", a)
	}
}

func TestConnectURLMissing(t *testing.T) {
	_, err := db.Connect(context.Background(), "", "DATABASE_URL", ".env")
	if err == nil || !strings.Contains(err.Error(), "DATABASE_URL is not set (checked the environment and .env).") {
		t.Fatalf("err = %v", err)
	}
	if !errs.HasCode(err, errs.CodeURLMissing) {
		t.Fatalf("code: %v", err)
	}
}

func TestConnectURLInvalidDoesNotEchoString(t *testing.T) {
	const conn = "postgres://user:s3cretpw@host:notaport/db"
	_, err := db.Connect(context.Background(), conn, "DATABASE_URL", ".env")
	if err == nil || !errs.HasCode(err, errs.CodeURLInvalid) {
		t.Fatalf("err = %v", err)
	}
	for _, s := range []string{"s3cretpw", conn, "notaport"} {
		if strings.Contains(err.Error(), s) {
			t.Fatalf("error leaks %q: %v", s, err)
		}
	}
}

func TestConnectFailureRedactsPassword(t *testing.T) {
	_, err := db.Connect(context.Background(), "postgres://user:s3cretpw@127.0.0.1:1/dbname?connect_timeout=2", "DATABASE_URL", ".env")
	if err == nil || !errs.HasCode(err, errs.CodeConnectionFailed) {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "s3cretpw") || !strings.Contains(err.Error(), "could not connect to user@127.0.0.1:1/dbname") {
		t.Fatalf("err = %v", err)
	}
}

func TestFormatSQLErrorGutterWidens(t *testing.T) {
	text := strings.Repeat("select 1;\n", 11) + "oops;"
	pos := len([]rune(strings.Repeat("select 1;\n", 11))) + 1
	got := db.FormatSQLError(&pgconn.PgError{Message: "boom", Code: "42601", Position: int32(pos)}, text, "f.sql")
	lines := strings.Split(got, "\n")
	n := len(lines)
	if lines[n-2] != "  12 | oops;" || lines[n-1] != "     | ^" {
		t.Fatalf("got:\n%s", got)
	}
}

func TestConnectFailureRedactsTarget(t *testing.T) {
	tests := []struct {
		name, url, want string
		absent          []string
	}{
		{"escaped user, ipv6 host", "postgres://a%40b:p%2Fw@[::1]:1/d%20b?connect_timeout=2", "could not connect to a@b@::1:1/d b", []string{"p/w", "p%2Fw"}},
		{"password query param", "postgres://app@127.0.0.1:1/app?password=hunter2&connect_timeout=2", "", []string{"hunter2"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := db.Connect(context.Background(), tc.url, "DATABASE_URL", ".env")
			if err == nil {
				t.Fatal("expected error")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want it to contain %q", err, tc.want)
			}
			for _, s := range tc.absent {
				if strings.Contains(err.Error(), s) {
					t.Fatalf("error leaks %q: %v", s, err)
				}
			}
		})
	}
}

func TestConnectURLInvalidKeywordStringDoesNotEcho(t *testing.T) {
	_, err := db.Connect(context.Background(), "not a url, pw=s3cr3t-pw", "DATABASE_URL", ".env")
	if !errs.HasCode(err, errs.CodeURLInvalid) {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "s3cr3t-pw") {
		t.Fatalf("error leaks secret: %v", err)
	}
}
