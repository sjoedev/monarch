package migration

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"unicode/utf8"

	"github.com/sjoedev/monarch/internal/app"
	"github.com/sjoedev/monarch/internal/errs"
)

// File is a migration read from disk.
type File struct {
	Name
	// Path is the file's path.
	Path string
	// Text is the normalized contents.
	Text []byte
	// Checksum is the SHA-256 of Text, in hex.
	Checksum      string
	NoTransaction bool
}

// Discover reads and validates every migration in dir, in ID order. Problems
// with the files are collected and returned together as an errs.List.
func Discover(dir string) ([]File, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
			return nil, errs.New(errs.CodeMigrationDirMissing,
				"migrations directory not found: %s. Run `%s new` to create it.", dir, app.Name)
		}
		return nil, err
	}

	var problems errs.List
	var files []File
	seen := map[string]string{} // ID -> filename
	for _, entry := range entries {
		filename := entry.Name()
		if !strings.HasSuffix(filename, ".sql") {
			continue
		}
		path := filepath.Join(dir, filename)
		if info, err := os.Stat(path); err != nil {
			return nil, err
		} else if info.IsDir() {
			continue
		}

		name, ok := ParseFilename(filename)
		if !ok {
			problems = append(problems, errs.New(errs.CodeBadFilename,
				"bad migration filename: %s. Expected <14-digit UTC timestamp>[-<lowercase-slug>].sql, "+
					"such as 20261125143000-add-users.sql.", filename))
			continue
		}
		if first, dup := seen[name.ID]; dup {
			problems = append(problems, errs.New(errs.CodeDuplicateID,
				"duplicate migration ID %s: %s and %s.", name.ID, first, filename))
			continue
		}
		seen[name.ID] = filename

		raw, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		if !utf8.Valid(raw) {
			problems = append(problems, errs.New(errs.CodeInvalidEncoding, "%s is not valid UTF-8.", filename))
			continue
		}
		text := Normalize(raw)
		files = append(files, File{
			Name: name, Path: path, Text: text, Checksum: Checksum(text),
			NoTransaction: HasNoTransactionDirective(text),
		})
	}

	if len(problems) > 0 {
		return nil, problems
	}
	sort.Slice(files, func(i, j int) bool { return files[i].ID < files[j].ID })
	return files, nil
}
