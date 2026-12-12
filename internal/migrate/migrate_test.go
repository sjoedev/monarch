package migrate_test

import (
	"strings"
	"testing"
	"time"

	"github.com/sjoedev/monarch/internal/migrate"
	"github.com/sjoedev/monarch/internal/migration"
)

func file(id, slug, sum string) migration.File {
	stem := id
	if slug != "" {
		stem = id + "-" + slug
	}
	return migration.File{Name: migration.Name{ID: id, Slug: slug, Stem: stem}, Path: stem + ".sql", Checksum: sum}
}

func row(id, slug, sum string) migrate.AppliedRow {
	return migrate.AppliedRow{ID: id, Name: slug, Checksum: sum, AppliedAt: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)}
}

func kinds(p migrate.Plan) []string {
	var out []string
	for _, pr := range p.Problems {
		out = append(out, string(pr.Kind)+":"+pr.ID)
	}
	return out
}

func eq(t *testing.T, got, want []string) {
	t.Helper()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestCompareClean(t *testing.T) {
	files := []migration.File{file("20260101000000", "a", "x"), file("20260102000000", "b", "y"), file("20260103000000", "", "z")}
	p := migrate.Compare(files, []migrate.AppliedRow{row("20260101000000", "a", "x")})
	if len(p.Problems) != 0 {
		t.Fatalf("problems: %v", p.Problems)
	}
	if len(p.Pending) != 2 || p.Pending[0].ID != "20260102000000" || p.Pending[1].ID != "20260103000000" {
		t.Fatalf("pending: %v", p.Pending)
	}
	if len(p.Migrations) != 3 {
		t.Fatalf("migrations: %v", p.Migrations)
	}
	for i, wantApplied := range []bool{true, false, false} {
		if p.Migrations[i].Applied != wantApplied {
			t.Errorf("migration %d applied = %v", i, p.Migrations[i].Applied)
		}
	}
	if p.Migrations[0].Stem != "20260101000000-a" || p.Migrations[0].AppliedAt.IsZero() {
		t.Errorf("entry 0: %+v", p.Migrations[0])
	}
}

func TestCompareEmpty(t *testing.T) {
	p := migrate.Compare(nil, nil)
	if len(p.Problems) != 0 || len(p.Pending) != 0 {
		t.Fatalf("%+v", p)
	}
}

func TestCompareChanged(t *testing.T) {
	p := migrate.Compare([]migration.File{file("20260101000000", "a", "new")}, []migrate.AppliedRow{row("20260101000000", "a", "old")})
	eq(t, kinds(p), []string{"changed:20260101000000"})
	pr := p.Problems[0]
	if pr.Kind != migrate.Changed || pr.Stem != "20260101000000-a" || pr.Detail != "applied 2026-01-02, file edited since" {
		t.Fatalf("%+v", pr)
	}
	if len(p.Pending) != 0 {
		t.Fatalf("changed file must not be pending: %v", p.Pending)
	}
}

func TestCompareMissing(t *testing.T) {
	p := migrate.Compare(nil, []migrate.AppliedRow{row("20260101000000", "a", "x"), row("20260102000000", "", "y")})
	eq(t, kinds(p), []string{"missing:20260101000000", "missing:20260102000000"})
	if p.Problems[0].Stem != "20260101000000-a" || p.Problems[1].Stem != "20260102000000" {
		t.Fatalf("stems: %+v", p.Problems)
	}
	if p.Problems[0].Detail != "applied 2026-01-02, file not found" {
		t.Fatalf("detail: %q", p.Problems[0].Detail)
	}
}

func TestCompareMissingDateIsUTC(t *testing.T) {
	r := row("20260101000000", "", "x")
	r.AppliedAt = time.Date(2026, 1, 2, 23, 30, 0, 0, time.FixedZone("x", -5*3600)) // 2026-01-03 04:30 UTC
	p := migrate.Compare(nil, []migrate.AppliedRow{r})
	if p.Problems[0].Detail != "applied 2026-01-03, file not found" {
		t.Fatalf("detail: %q", p.Problems[0].Detail)
	}
}

func TestCompareOutOfOrder(t *testing.T) {
	files := []migration.File{file("20260101000000", "a", "x"), file("20260102000000", "late", "y"), file("20260103000000", "c", "z")}
	p := migrate.Compare(files, []migrate.AppliedRow{row("20260101000000", "a", "x"), row("20260103000000", "c", "z")})
	eq(t, kinds(p), []string{"out of order:20260102000000"})
	pr := p.Problems[0]
	if pr.Kind != migrate.OutOfOrder || pr.LatestApplied != "20260103000000" || pr.Detail != "older than latest applied 20260103000000" {
		t.Fatalf("%+v", pr)
	}
}

func TestCompareNewerPendingIsFine(t *testing.T) {
	p := migrate.Compare([]migration.File{file("20260101000000", "", "x"), file("20260102000000", "", "y")},
		[]migrate.AppliedRow{row("20260101000000", "", "x")})
	if len(p.Problems) != 0 {
		t.Fatalf("%v", p.Problems)
	}
}

func TestCompareCombinedAndSorted(t *testing.T) {
	files := []migration.File{
		file("20260102000000", "chg2", "new"),
		file("20260103000000", "ooo", "o"),
		file("20260101000000", "chg1", "new"),
		file("20260106000000", "top", "t"),
	}
	rows := []migrate.AppliedRow{
		row("20260101000000", "chg1", "old"),
		row("20260102000000", "chg2", "old"),
		row("20260104000000", "gone2", "g"),
		row("20260105000000", "gone1", "g"),
		row("20260106000000", "top", "t"),
	}
	// ooo (…03) is older than latest applied (…06).
	p := migrate.Compare(files, rows)
	eq(t, kinds(p), []string{
		"missing:20260104000000", "missing:20260105000000",
		"changed:20260101000000", "changed:20260102000000",
		"out of order:20260103000000",
	})
}

func TestExplain(t *testing.T) {
	ch := migrate.Problem{Kind: migrate.Changed, ID: "20260101000000", Stem: "20260101000000-a", Detail: "applied 2026-01-02, file edited since"}
	want := "Changed migration: 20260101000000-a was edited after it was applied (applied 2026-01-02, file edited since). " +
		"Applied migrations are immutable: restore the file, and put the change in a new migration."
	if got := ch.Explain(); got != want {
		t.Errorf("changed:\n%q\nwant\n%q", got, want)
	}
	mi := migrate.Problem{Kind: migrate.Missing, ID: "20260101000000", Stem: "20260101000000-a", Detail: "applied 2026-01-02, file not found"}
	want = "Missing migration: 20260101000000-a is recorded as applied (applied 2026-01-02, file not found). " +
		"Applied migrations cannot be deleted: restore the file."
	if got := mi.Explain(); got != want {
		t.Errorf("missing:\n%q\nwant\n%q", got, want)
	}
	oo := migrate.Problem{Kind: migrate.OutOfOrder, ID: "20260102000000", Stem: "20260102000000-late", Detail: "older than latest applied 20260103000000", LatestApplied: "20260103000000"}
	got := oo.Explain()
	for _, s := range []string{"20260102000000-late", "20260103000000", "`monarch new late`", "`monarch db reset`"} {
		if !strings.Contains(got, s) {
			t.Errorf("out of order explain missing %q: %s", s, got)
		}
	}
	un := migrate.Problem{Kind: migrate.OutOfOrder, ID: "20260102000000", Stem: "20260102000000", LatestApplied: "20260103000000"}
	if g := un.Explain(); !strings.Contains(g, "`monarch new`") {
		t.Errorf("unnamed explain: %s", g)
	}
}

func TestCompareRenamedSlugIsFine(t *testing.T) {
	p := migrate.Compare([]migration.File{file("20260101000000", "new-name", "x")}, []migrate.AppliedRow{row("20260101000000", "old-name", "x")})
	if len(p.Problems) != 0 || len(p.Pending) != 0 {
		t.Fatalf("problems: %v pending: %v", p.Problems, p.Pending)
	}
}

func TestCompareNewestAppliedCountsWhenFileGone(t *testing.T) {
	files := []migration.File{file("20260101000000", "a", "x"), file("20260102000000", "b", "y")}
	p := migrate.Compare(files, []migrate.AppliedRow{row("20260103000000", "c", "z")})
	eq(t, kinds(p), []string{"missing:20260103000000", "out of order:20260101000000", "out of order:20260102000000"})
}
