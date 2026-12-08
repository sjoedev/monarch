package migration

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"strings"

	"github.com/sjoedev/monarch/internal/app"
)

// Normalize strips a leading BOM and converts CRLF and lone CR to LF.
func Normalize(b []byte) []byte {
	b = bytes.TrimPrefix(b, []byte("\xEF\xBB\xBF"))
	b = bytes.ReplaceAll(b, []byte("\r\n"), []byte("\n"))
	return bytes.ReplaceAll(b, []byte("\r"), []byte("\n"))
}

// Checksum returns the lowercase hex SHA-256 of normalized contents.
func Checksum(normalized []byte) string {
	sum := sha256.Sum256(normalized)
	return hex.EncodeToString(sum[:])
}

// HasNoTransactionDirective reports whether the leading comment block holds
// the exact no-transaction line. Scanning stops at the first line that is
// neither blank nor a "--" comment.
func HasNoTransactionDirective(normalized []byte) bool {
	for _, raw := range strings.Split(string(normalized), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		if !strings.HasPrefix(line, "--") {
			return false
		}
		if line == app.NoTransactionDirective {
			return true
		}
	}
	return false
}
