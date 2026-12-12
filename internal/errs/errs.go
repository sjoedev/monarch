// Package errs defines the expected failures that the CLI reports without a stack trace.
package errs

import (
	"fmt"
	"strings"
)

// Code identifies the kind of an expected failure.
type Code string

// Error codes.
const (
	CodeUsage               Code = "USAGE"
	CodeConfigInvalid       Code = "CONFIG_INVALID"
	CodeBadFilename         Code = "BAD_FILENAME"
	CodeDuplicateID         Code = "DUPLICATE_ID"
	CodeInvalidEncoding     Code = "INVALID_ENCODING"
	CodeMigrationDirMissing Code = "MIGRATION_DIR_MISSING"
	CodeURLMissing          Code = "URL_MISSING"
	CodeURLInvalid          Code = "URL_INVALID"
	CodeConnectionFailed    Code = "CONNECTION_FAILED"
	CodeDrift               Code = "DRIFT"
	CodeOutOfOrder          Code = "OUT_OF_ORDER"
	CodeMigrationFailed     Code = "MIGRATION_FAILED"
	CodeHostNotAllowed      Code = "HOST_NOT_ALLOWED"
	CodeProtectedDatabase   Code = "PROTECTED_DATABASE"
	CodeNotConfirmed        Code = "NOT_CONFIRMED"
	CodeAborted             Code = "ABORTED"
	CodeDBExists            Code = "DB_EXISTS"
	CodeSeedMissing         Code = "SEED_MISSING"
	CodeSeedFailed          Code = "SEED_FAILED"
)

// Error is an expected failure with a code.
type Error struct {
	Code    Code
	Message string
	Err     error
}

// New returns an Error with a formatted message.
func New(code Code, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// Wrap is like New and keeps err as the cause.
func Wrap(code Code, err error, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...), Err: err}
}

// Error returns the message.
func (e *Error) Error() string { return e.Message }

// Unwrap returns the cause, if any.
func (e *Error) Unwrap() error { return e.Err }

// List is several problems reported together.
type List []*Error

// Error joins the messages, one per line.
func (l List) Error() string {
	msgs := make([]string, len(l))
	for i, e := range l {
		msgs[i] = e.Message
	}
	return strings.Join(msgs, "\n")
}

// Unwrap lets errors.Is and errors.As look at every problem.
func (l List) Unwrap() []error {
	out := make([]error, len(l))
	for i, e := range l {
		out[i] = e
	}
	return out
}

// HasCode reports whether err, or any error it wraps, has the given code.
func HasCode(err error, code Code) bool {
	if err == nil {
		return false
	}
	if e, ok := err.(*Error); ok && e.Code == code {
		return true
	}
	switch u := err.(type) {
	case interface{ Unwrap() error }:
		return HasCode(u.Unwrap(), code)
	case interface{ Unwrap() []error }:
		for _, child := range u.Unwrap() {
			if HasCode(child, code) {
				return true
			}
		}
	}
	return false
}
