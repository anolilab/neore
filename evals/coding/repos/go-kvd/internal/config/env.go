package config

import "strings"

// EnvName is the environment variable that overrides a key: KVD_ and the key in capitals.
func EnvName(key string) string { return "KVD_" + strings.ToUpper(key) }

// ApplyEnv overrides settings from lookup (os.LookupEnv, or a map's lookup in tests) and validates the result.
func (c Config) ApplyEnv(lookup func(string) (string, bool)) (Config, error) {
	for _, key := range Keys() {
		value, ok := lookup(EnvName(key))
		if !ok {
			continue
		}
		if err := c.set(key, value); err != nil {
			return c, err
		}
	}
	return c, c.Validate()
}
