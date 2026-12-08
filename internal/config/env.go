package config

import (
	"bytes"
	"errors"
	"io/fs"
	"os"

	"github.com/joho/godotenv"

	"github.com/sjoedev/monarch/internal/errs"
)

// LookupConnectionString returns the connection string held in the variable
// urlEnv: from lookup if set and non-empty, else from the dotenv file envFile.
// It returns "" when neither has it. Nothing is written to the process environment.
func LookupConnectionString(urlEnv, envFile string, lookup func(string) (string, bool)) (string, error) {
	if v, ok := lookup(urlEnv); ok && v != "" {
		return v, nil
	}
	raw, err := os.ReadFile(envFile)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil
		}
		// Reading a directory fails with a different error on each OS.
		if info, serr := os.Stat(envFile); serr == nil && info.IsDir() {
			return "", nil
		}
		return "", errs.Wrap(errs.CodeConfigInvalid, err, "could not read %s: %v", envFile, err)
	}
	vars, err := godotenv.UnmarshalBytes(bytes.TrimPrefix(raw, bom))
	if err != nil {
		return "", errs.Wrap(errs.CodeConfigInvalid, err, "could not parse %s: %v", envFile, err)
	}
	return vars[urlEnv], nil
}
