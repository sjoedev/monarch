package errs_test

import (
	"errors"
	"fmt"
	"testing"

	"github.com/sjoedev/monarch/internal/errs"
)

func TestHasCode(t *testing.T) {
	base := errs.New(errs.CodeBadFilename, "bad %s", "x")
	tests := []struct {
		name string
		err  error
		code errs.Code
		want bool
	}{
		{"direct", base, errs.CodeBadFilename, true},
		{"other code", base, errs.CodeUsage, false},
		{"wrapped", fmt.Errorf("ctx: %w", base), errs.CodeBadFilename, true},
		{"list", errs.List{errs.New(errs.CodeUsage, "a"), base}, errs.CodeBadFilename, true},
		{"list missing", errs.List{base}, errs.CodeDuplicateID, false},
		{"plain", errors.New("x"), errs.CodeUsage, false},
		{"nil", nil, errs.CodeUsage, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := errs.HasCode(tt.err, tt.code); got != tt.want {
				t.Fatalf("HasCode = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestErrorMessages(t *testing.T) {
	e := errs.New(errs.CodeUsage, "hello %d", 3)
	if e.Error() != "hello 3" {
		t.Fatalf("got %q", e.Error())
	}
	l := errs.List{errs.New(errs.CodeUsage, "a"), errs.New(errs.CodeUsage, "b")}
	if l.Error() != "a\nb" {
		t.Fatalf("got %q", l.Error())
	}
}
