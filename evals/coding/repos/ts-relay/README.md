# relay

Reads structured log lines (`key=value` pairs, quoted values allowed) and routes each one to the destinations of the rules it matches.

```text
src/parser.ts        a log line into an entry
src/rules.ts         rule expressions (level, message, field tests)
src/format.ts        output templates
src/config.ts        the configuration file and its environment overrides
src/destinations.ts  console, file and memory destinations
src/route.ts         the router
src/cli.ts           the command line
bin/relay.ts         the entry point (real files and clock)
vendor/minischema    the one dependency, vendored; do not edit
docs/config.md       every setting
```

Test: `node --test "test/*.test.ts"` (Node 24 runs TypeScript by removing the types). Type check: `tsc --noEmit -p tsconfig.json`.
