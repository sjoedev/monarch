package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"sort"
	"strings"

	"github.com/sjoedev/monarch/internal/errs"
)

var bom = []byte("\xEF\xBB\xBF")

var (
	stringKeys  = []string{"dir", "table", "envFile", "urlEnv", "lockTimeout"}
	settingKeys = append(append([]string{}, stringKeys...), "allowedHosts")
)

// readFile reads and validates a config file. A missing file returns
// (nil, nil) unless explicit is set. display names the file in messages.
func readFile(path, display string, explicit bool) (*Settings, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			if !explicit {
				return nil, nil
			}
			return nil, errs.New(errs.CodeConfigInvalid, "config file not found: %s", display)
		}
		return nil, errs.Wrap(errs.CodeConfigInvalid, err, "could not read %s: %v", display, err)
	}

	dec := json.NewDecoder(bytes.NewReader(bytes.TrimPrefix(raw, bom)))
	var value any
	err = dec.Decode(&value)
	if err == nil {
		// Anything after the first value is invalid.
		if _, extra := dec.Token(); !errors.Is(extra, io.EOF) {
			err = errors.New("unexpected data after the top-level value")
		}
	}
	if err != nil {
		return nil, errs.Wrap(errs.CodeConfigInvalid, err, "%s is not valid JSON: %v", display, err)
	}
	return validate(value, display)
}

// validate checks the shape of a decoded config file.
func validate(value any, display string) (*Settings, error) {
	fail := func(format string, args ...any) error {
		return errs.New(errs.CodeConfigInvalid, "%s: %s", display, fmt.Sprintf(format, args...))
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, fail("expected a JSON object.")
	}

	keys := make([]string, 0, len(obj))
	for k := range obj {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !contains(settingKeys, k) {
			return nil, fail("unknown key %q (known keys: %s).", k, strings.Join(settingKeys, ", "))
		}
	}

	strs := map[string]string{}
	for _, k := range stringKeys {
		v, present := obj[k]
		if !present {
			continue
		}
		s, ok := v.(string)
		if !ok || s == "" {
			return nil, fail(`%q must be a non-empty string.`, k)
		}
		strs[k] = s
	}
	s := &Settings{
		Dir: strs["dir"], Table: strs["table"], EnvFile: strs["envFile"],
		URLEnv: strs["urlEnv"], LockTimeout: strs["lockTimeout"],
	}

	if v, present := obj["allowedHosts"]; present {
		items, ok := v.([]any)
		if !ok {
			return nil, fail(`"allowedHosts" must be an array of strings.`)
		}
		s.AllowedHosts = make([]string, 0, len(items))
		for _, item := range items {
			h, ok := item.(string)
			if !ok {
				return nil, fail(`"allowedHosts" must be an array of strings.`)
			}
			s.AllowedHosts = append(s.AllowedHosts, h)
		}
	}

	if s.Table != "" {
		if _, err := ParseTableName(s.Table); err != nil {
			return nil, fail("%s", err)
		}
	}
	return s, nil
}

func contains(list []string, s string) bool {
	for _, item := range list {
		if item == s {
			return true
		}
	}
	return false
}
