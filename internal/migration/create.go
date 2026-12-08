package migration

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

const idLayout = "20060102150405"

var idPrefixPattern = regexp.MustCompile(`^\d{14}`)

// ID formats t as a 14-digit UTC timestamp.
func ID(t time.Time) string {
	return t.UTC().Format(idLayout)
}

// Template returns the starting contents of a new migration file.
func Template(id, slug string) string {
	if slug != "" {
		id += "-" + slug
	}
	return "-- " + id + "\n\n"
}

// Created is a migration file made by Create.
type Created struct {
	Name
	Path string
}

// Create writes a new migration file in dir, making dir if needed. It starts
// at now and steps forward a second at a time past IDs that are taken. It never
// overwrites a file.
func Create(dir, name string, now time.Time) (Created, error) {
	slug, err := Slugify(name)
	if err != nil {
		return Created{}, err
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return Created{}, err
	}
	taken, err := takenIDs(dir)
	if err != nil {
		return Created{}, err
	}

	when := now.UTC().Truncate(time.Second)
	for ; ; when = when.Add(time.Second) {
		id := ID(when)
		if taken[id] {
			continue
		}
		stem := id
		if slug != "" {
			stem += "-" + slug
		}
		path := filepath.Join(dir, stem+".sql")
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if errors.Is(err, fs.ErrExist) {
			continue
		}
		if err != nil {
			return Created{}, err
		}
		_, werr := f.WriteString(Template(id, slug))
		if cerr := f.Close(); werr == nil {
			werr = cerr
		}
		if werr != nil {
			return Created{}, werr
		}
		return Created{Name: Name{ID: id, Slug: slug, Stem: stem}, Path: path}, nil
	}
}

// takenIDs returns the IDs in use, going by filename prefix only so that
// badly named files still reserve theirs.
func takenIDs(dir string) (map[string]bool, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	taken := map[string]bool{}
	for _, e := range entries {
		if id := idPrefixPattern.FindString(e.Name()); id != "" {
			taken[id] = true
		}
	}
	return taken, nil
}
