package version

import (
	"runtime/debug"
	"testing"
)

func TestResolve(t *testing.T) {
	info := func(v string) *debug.BuildInfo { return &debug.BuildInfo{Main: debug.Module{Version: v}} }
	tests := []struct {
		name    string
		ldflags string
		info    *debug.BuildInfo
		ok      bool
		want    string
	}{
		{"ldflags wins", "v1.2.3", info("v9.9.9"), true, "1.2.3"},
		{"ldflags without v", "1.2.3", nil, false, "1.2.3"},
		{"build info", "", info("v0.3.0"), true, "0.3.0"},
		{"build info devel", "", info("(devel)"), true, "dev"},
		{"build info empty", "", info(""), true, "dev"},
		{"no build info", "", nil, false, "dev"},
		{"not ok", "", info("v1.0.0"), false, "dev"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := resolve(tt.ldflags, tt.info, tt.ok); got != tt.want {
				t.Fatalf("resolve = %q, want %q", got, tt.want)
			}
		})
	}
}
