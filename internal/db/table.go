package db

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/sjoedev/monarch/internal/config"
	"github.com/sjoedev/monarch/internal/errs"
)

// Table is the resolved migrations table. Every query uses its quoted,
// schema-qualified form, so a migration changing search_path cannot redirect it.
type Table struct {
	Schema, Name string
	// SchemaGiven is true when the schema came from the configuration.
	SchemaGiven bool
}

// Row is one applied migration. Name is the slug, "" if unnamed.
type Row struct {
	ID, Name, Checksum string
	AppliedAt          time.Time
}

// ResolveTable pins an unqualified name to current_schema().
func (c *Conn) ResolveTable(ctx context.Context, name config.TableName) (Table, error) {
	if name.Schema != "" {
		return Table{Schema: name.Schema, Name: name.Name, SchemaGiven: true}, nil
	}
	var schema *string
	if err := c.QueryRow(ctx, "select current_schema()").Scan(&schema); err != nil {
		return Table{}, err
	}
	if schema == nil {
		return Table{}, errs.New(errs.CodeConfigInvalid,
			"no schema to put the migrations table in: search_path is empty. Use a schema-qualified --table.")
	}
	return Table{Schema: *schema, Name: name.Name}, nil
}

// String is the unquoted "schema.name".
func (t Table) String() string { return t.Schema + "." + t.Name }

// Quoted is the quoted "schema"."name".
func (t Table) Quoted() string { return pgx.Identifier{t.Schema, t.Name}.Sanitize() }

// Exists reports whether the table exists, without creating anything.
func (c *Conn) Exists(ctx context.Context, t Table) (bool, error) {
	var ok bool
	err := c.QueryRow(ctx, `select exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
		where n.nspname = $1 and c.relname = $2 and c.relkind in ('r', 'p'))`, t.Schema, t.Name).Scan(&ok)
	return ok, err
}

// Ensure creates the schema (only when it is missing) and the table.
func (c *Conn) Ensure(ctx context.Context, t Table) error {
	if t.SchemaGiven {
		var have bool
		if err := c.QueryRow(ctx, "select exists (select 1 from pg_namespace where nspname = $1)", t.Schema).Scan(&have); err != nil {
			return err
		}
		if !have {
			if _, err := c.Exec(ctx, "create schema "+pgx.Identifier{t.Schema}.Sanitize()); err != nil {
				return err
			}
		}
	}
	_, err := c.Exec(ctx, fmt.Sprintf(`create table if not exists %s (
		id text primary key,
		name text not null,
		checksum text not null,
		applied_at timestamptz not null default now()
	)`, t.Quoted()))
	return err
}

// Applied returns every recorded migration in ID order.
func (c *Conn) Applied(ctx context.Context, t Table) ([]Row, error) {
	rows, err := c.Query(ctx, fmt.Sprintf("select id, name, checksum, applied_at from %s order by id", t.Quoted()))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Row
	for rows.Next() {
		var r Row
		if err := rows.Scan(&r.ID, &r.Name, &r.Checksum, &r.AppliedAt); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Record inserts the row for an applied migration.
func (c *Conn) Record(ctx context.Context, t Table, id, name, checksum string) error {
	_, err := c.Exec(ctx, fmt.Sprintf("insert into %s (id, name, checksum) values ($1, $2, $3)", t.Quoted()), id, name, checksum)
	return err
}

// Run sends text as one simple-protocol call and checks every result.
func (c *Conn) Run(ctx context.Context, text string) error {
	results, err := c.PgConn().Exec(ctx, text).ReadAll()
	if err != nil {
		return err
	}
	for _, r := range results {
		if r.Err != nil {
			return r.Err
		}
	}
	return nil
}
