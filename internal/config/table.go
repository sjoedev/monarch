package config

import (
	"regexp"

	"github.com/sjoedev/monarch/internal/errs"
)

var tableNamePattern = regexp.MustCompile(`^(?:([A-Za-z_][A-Za-z0-9_]*)\.)?([A-Za-z_][A-Za-z0-9_]*)$`)

// TableName is a possibly schema-qualified table name.
type TableName struct {
	// Schema is empty when the name is unqualified.
	Schema string
	Name   string
}

// String returns "name" or "schema.name", unquoted.
func (t TableName) String() string {
	if t.Schema == "" {
		return t.Name
	}
	return t.Schema + "." + t.Name
}

// ParseTableName parses "name" or "schema.name". Each part must be a plain identifier.
func ParseTableName(s string) (TableName, error) {
	m := tableNamePattern.FindStringSubmatch(s)
	if m == nil {
		return TableName{}, errs.New(errs.CodeConfigInvalid,
			`invalid table name %q: use "name" or "schema.name", `+
				"each part starting with a letter or underscore and containing only letters, digits and underscores.", s)
	}
	return TableName{Schema: m[1], Name: m[2]}, nil
}
