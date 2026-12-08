// Package migration finds, reads, creates and scaffolds migration files.
package migration

import (
	"regexp"
	"strings"

	"github.com/sjoedev/monarch/internal/errs"
)

var (
	filenamePattern = regexp.MustCompile(`^(\d{14})(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?\.sql$`)
	nonSlugPattern  = regexp.MustCompile(`[^a-z0-9]+`)
)

// Name identifies a migration by its filename.
type Name struct {
	// ID is the 14-digit UTC timestamp.
	ID string
	// Slug is "" when the migration is unnamed.
	Slug string
	// Stem is the filename without ".sql".
	Stem string
}

// ParseFilename splits a migration filename into its parts.
func ParseFilename(filename string) (Name, bool) {
	m := filenamePattern.FindStringSubmatch(filename)
	if m == nil {
		return Name{}, false
	}
	return Name{ID: m[1], Slug: m[2], Stem: strings.TrimSuffix(filename, ".sql")}, true
}

// Slugify turns a free-form name into a filename slug. An empty name gives an
// empty slug (an unnamed migration). A non-empty name with no letters or
// digits is a usage error.
func Slugify(name string) (string, error) {
	if name == "" {
		return "", nil
	}
	slug := strings.Trim(nonSlugPattern.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if slug == "" {
		return "", errs.New(errs.CodeUsage, "the name %q has no letters or digits to build a filename from.", name)
	}
	return slug, nil
}
