package db

import (
	"context"
	"crypto/sha256"
	"encoding/binary"

	"github.com/sjoedev/monarch/internal/app"
)

// LockKey is the advisory lock key for a resolved "schema.table": the first
// 8 bytes of the SHA-256 of "monarch:" plus the name, read as a big-endian int64.
func LockKey(qualifiedTable string) int64 {
	sum := sha256.Sum256([]byte(app.Name + ":" + qualifiedTable))
	return int64(binary.BigEndian.Uint64(sum[:8]))
}

// Lock takes the session advisory lock. If another session holds it, waiting
// is called once before blocking until it is free. Closing the connection releases it.
func (c *Conn) Lock(ctx context.Context, key int64, waiting func()) error {
	var got bool
	if err := c.QueryRow(ctx, "select pg_try_advisory_lock($1)", key).Scan(&got); err != nil {
		return err
	}
	if got {
		return nil
	}
	if waiting != nil {
		waiting()
	}
	_, err := c.Exec(ctx, "select pg_advisory_lock($1)", key)
	return err
}
