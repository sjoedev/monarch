package migration

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// ScaffoldResult is a path handled by Scaffold.
type ScaffoldResult struct {
	Path string
	// Created is false when the path already existed.
	Created bool
}

// Scaffold creates the migrations directory and, when their paths are not "",
// an empty seed file and a config file holding "{}". It never overwrites, so
// running it twice is safe.
func Scaffold(migrationsDir, seedFile, configFile string) ([]ScaffoldResult, error) {
	existed := false
	if info, err := os.Stat(migrationsDir); err == nil {
		existed = info.IsDir()
	}
	if err := os.MkdirAll(migrationsDir, 0o755); err != nil {
		return nil, err
	}
	results := []ScaffoldResult{{Path: migrationsDir, Created: !existed}}

	files := []struct{ path, contents string }{
		{seedFile, ""},
		// An empty file is not valid JSON, so later commands would reject it.
		{configFile, "{}\n"},
	}
	for _, f := range files {
		if f.path == "" {
			continue
		}
		created, err := createFile(f.path, f.contents)
		if err != nil {
			return nil, err
		}
		results = append(results, ScaffoldResult{Path: f.path, Created: created})
	}
	return results, nil
}

// createFile writes a new file, reporting false if it already exists.
func createFile(path, contents string) (bool, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return false, err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if errors.Is(err, fs.ErrExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, werr := f.WriteString(contents)
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	return werr == nil, werr
}
