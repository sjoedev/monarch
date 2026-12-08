// Package migrate compares migration files with the applied rows and runs the pending ones.
package migrate

import (
	"fmt"
	"sort"
	"time"

	"github.com/sjoedev/monarch/internal/app"
	"github.com/sjoedev/monarch/internal/migration"
)

// AppliedRow is a migration recorded in the database. Name is the slug, "" if unnamed.
type AppliedRow struct {
	ID, Name, Checksum string
	AppliedAt          time.Time
}

// ProblemKind says how files and rows disagree.
type ProblemKind string

// Problem kinds, in report order.
const (
	Missing    ProblemKind = "missing"
	Changed    ProblemKind = "changed"
	OutOfOrder ProblemKind = "out of order"
)

// Problem is one disagreement between a file and the applied rows.
type Problem struct {
	Kind          ProblemKind
	ID, Stem      string
	Detail        string
	LatestApplied string
}

// Explain says what is wrong and what to do about it.
func (p Problem) Explain() string {
	switch p.Kind {
	case Changed:
		return fmt.Sprintf("Changed migration: %s was edited after it was applied (%s). "+
			"Applied migrations are immutable: restore the file, and put the change in a new migration.", p.Stem, p.Detail)
	case Missing:
		return fmt.Sprintf("Missing migration: %s is recorded as applied (%s). "+
			"Applied migrations cannot be deleted: restore the file.", p.Stem, p.Detail)
	}
	newCmd := "`" + app.Name + " new`"
	if slug := slugOf(p.ID, p.Stem); slug != "" {
		newCmd = "`" + app.Name + " new " + slug + "`"
	}
	return fmt.Sprintf("Out of order migration: %s is older than the latest applied migration (%s). "+
		"Move its contents into a new file from %s. In development, run `%s db reset` to start over.",
		p.Stem, p.LatestApplied, newCmd, app.Name)
}

// slugOf returns the part of stem after "<id>-", or "".
func slugOf(id, stem string) string {
	if len(stem) > len(id)+1 {
		return stem[len(id)+1:]
	}
	return ""
}

// Entry is one migration, applied or pending.
type Entry struct {
	ID, Stem, Path string
	Applied        bool
	AppliedAt      time.Time
}

// Plan is the result of comparing files with applied rows.
type Plan struct {
	// Migrations lists every file in ID order.
	Migrations []Entry
	// Problems are sorted: missing, changed, out of order, then by ID.
	Problems []Problem
	// Pending are the files to apply, in ID order. Changed files are not pending.
	Pending []migration.File
}

// Compare matches files (in ID order) against the applied rows. It is pure.
func Compare(files []migration.File, rows []AppliedRow) Plan {
	var plan Plan
	byID := make(map[string]AppliedRow, len(rows))
	latest := ""
	for _, r := range rows {
		byID[r.ID] = r
		latest = max(latest, r.ID)
	}
	seen := make(map[string]bool, len(files))
	for _, f := range files {
		seen[f.ID] = true
		row, applied := byID[f.ID]
		plan.Migrations = append(plan.Migrations, Entry{
			ID: f.ID, Stem: f.Stem, Path: f.Path, Applied: applied, AppliedAt: row.AppliedAt,
		})
		switch {
		case applied && row.Checksum != f.Checksum:
			plan.Problems = append(plan.Problems, Problem{Kind: Changed, ID: f.ID, Stem: f.Stem,
				Detail: "applied " + date(row) + ", file edited since"})
		case !applied:
			plan.Pending = append(plan.Pending, f)
			if f.ID < latest {
				plan.Problems = append(plan.Problems, Problem{Kind: OutOfOrder, ID: f.ID, Stem: f.Stem,
					Detail: "older than latest applied " + latest, LatestApplied: latest})
			}
		}
	}
	for _, r := range rows {
		if seen[r.ID] {
			continue
		}
		stem := r.ID
		if r.Name != "" {
			stem += "-" + r.Name
		}
		plan.Problems = append(plan.Problems, Problem{Kind: Missing, ID: r.ID, Stem: stem,
			Detail: "applied " + date(r) + ", file not found"})
	}
	rank := map[ProblemKind]int{Missing: 0, Changed: 1, OutOfOrder: 2}
	sort.SliceStable(plan.Problems, func(i, j int) bool {
		a, b := plan.Problems[i], plan.Problems[j]
		if a.Kind != b.Kind {
			return rank[a.Kind] < rank[b.Kind]
		}
		return a.ID < b.ID
	})
	return plan
}

func date(r AppliedRow) string { return r.AppliedAt.UTC().Format("2006-01-02") }
