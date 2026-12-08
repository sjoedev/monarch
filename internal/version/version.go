// Package version reports the version of the running binary.
package version

import (
	"runtime/debug"
	"strings"
)

// version is set at build time, for example:
//
//	go build -ldflags "-X github.com/sjoedev/monarch/internal/version.version=v1.2.3" ./cmd/monarch
var version string

// String returns the version without a leading "v". It prefers the ldflags
// value, then the module version recorded by `go install`, then "dev".
func String() string {
	info, ok := debug.ReadBuildInfo()
	return resolve(version, info, ok)
}

func resolve(ldflags string, info *debug.BuildInfo, ok bool) string {
	if ldflags != "" {
		return strings.TrimPrefix(ldflags, "v")
	}
	if ok && info != nil && info.Main.Version != "" && info.Main.Version != "(devel)" {
		return strings.TrimPrefix(info.Main.Version, "v")
	}
	return "dev"
}
