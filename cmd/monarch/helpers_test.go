package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

const adminURLEnv = "MONARCH_TEST_DATABASE_URL"

// testDB is a throwaway database.
type testDB struct {
	Name     string
	URL      string
	AdminURL string
}

func adminURL() string { return os.Getenv(adminURLEnv) }

// withDatabase returns adminURL pointing at another database.
func withDatabase(adminURL, name string) (string, error) {
	u, err := url.Parse(adminURL)
	if err != nil {
		return "", err
	}
	u.Path = "/" + name
	return u.String(), nil
}

// createTestDB creates a database with a random name. Call drop when done.
func createTestDB() (*testDB, func(), error) {
	admin := adminURL()
	buf := make([]byte, 6)
	if _, err := rand.Read(buf); err != nil {
		return nil, nil, err
	}
	name := "monarch_test_" + hex.EncodeToString(buf)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := pgx.Connect(ctx, admin)
	if err != nil {
		return nil, nil, err
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, "create database "+pgx.Identifier{name}.Sanitize()); err != nil {
		return nil, nil, err
	}
	u, err := withDatabase(admin, name)
	if err != nil {
		return nil, nil, err
	}
	drop := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		c, err := pgx.Connect(ctx, admin)
		if err != nil {
			return
		}
		defer c.Close(ctx)
		_, _ = c.Exec(ctx, "drop database if exists "+pgx.Identifier{name}.Sanitize()+" with (force)")
		// databases a test created next to it (db create / reset) are named <name>_...
		rows, err := c.Query(ctx, "select datname from pg_database where starts_with(datname, $1)", name+"_")
		if err != nil {
			return
		}
		extra, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return
		}
		for _, n := range extra {
			_, _ = c.Exec(ctx, "drop database if exists "+pgx.Identifier{n}.Sanitize()+" with (force)")
		}
	}
	return &testDB{Name: name, URL: u, AdminURL: admin}, drop, nil
}

// runSQL runs a (possibly multi-statement) simple-protocol query and renders
// every result row as tab-separated text, one row per line.
func runSQL(ctx context.Context, connURL, query string) (string, error) {
	conn, err := pgx.Connect(ctx, connURL)
	if err != nil {
		return "", err
	}
	defer conn.Close(ctx)
	results, err := conn.PgConn().Exec(ctx, query).ReadAll()
	if err != nil {
		return "", err
	}
	return renderResults(results), nil
}

func renderResults(results []*pgconn.Result) string {
	var b strings.Builder
	for _, r := range results {
		for _, row := range r.Rows {
			cells := make([]string, len(row))
			for i, c := range row {
				if c == nil {
					cells[i] = "NULL"
				} else {
					cells[i] = string(c)
				}
			}
			fmt.Fprintln(&b, strings.Join(cells, "\t"))
		}
	}
	return b.String()
}
