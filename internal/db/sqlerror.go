package db

import (
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5/pgconn"
)

// LineColumn converts a 1-based Postgres error position, counted in
// characters, into a 1-based line and column (also in characters).
func LineColumn(text string, position int) (line, column int) {
	line, column = 1, 1
	i := 1
	for _, r := range text {
		if i >= position {
			break
		}
		if r == '\n' {
			line++
			column = 1
		} else {
			column++
		}
		i++
	}
	return line, column
}

// FormatSQLError describes a Postgres error against the migration text in file.
// The result has no "error: " prefix and no trailing newline.
func FormatSQLError(e *pgconn.PgError, text, file string) string {
	lines := []string{fmt.Sprintf("%s [%s]", e.Message, e.Code)}
	if e.Position > 0 && file != "" {
		line, col := LineColumn(text, int(e.Position))
		lines = append(lines, fmt.Sprintf("  at %s:%d:%d", file, line, col), "")
		src := strings.Split(text, "\n")
		if line <= len(src) {
			num := fmt.Sprint(line)
			var pad strings.Builder
			runes := []rune(src[line-1])
			for _, r := range runes[:min(col-1, len(runes))] {
				if r == '\t' {
					pad.WriteByte('\t')
				} else {
					pad.WriteByte(' ')
				}
			}
			lines = append(lines,
				fmt.Sprintf("  %s | %s", num, src[line-1]),
				fmt.Sprintf("  %s | %s^", strings.Repeat(" ", len(num)), pad.String()))
		}
	}
	if e.Detail != "" {
		lines = append(lines, "detail: "+e.Detail)
	}
	if e.Hint != "" {
		lines = append(lines, "hint: "+e.Hint)
	}
	if e.InternalQuery != "" {
		ctx := "context: " + e.InternalQuery
		if e.InternalPosition > 0 {
			ctx += fmt.Sprintf(" (position %d)", e.InternalPosition)
		}
		lines = append(lines, ctx)
	}
	return strings.Join(lines, "\n")
}
