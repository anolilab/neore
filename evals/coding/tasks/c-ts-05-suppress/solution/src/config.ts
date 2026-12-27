// The configuration file is JSON, checked against the schema below with the vendored minischema library.
//
//   { "destinations": [{ "name": "errors", "kind": "file", "path": "errors.log", "flushInterval": 500 }],
//     "rules": [{ "when": "level>=error", "to": ["errors"] }] }
//
// Environment variables override the top-level numbers: `RELAY_` and the key in capitals with underscores (`RELAY_MAX_LINE_LENGTH`, `RELAY_FLUSH_INTERVAL`).
// The flush interval variable sets the default of every destination that does not name its own; so does `RELAY_SUPPRESS_FOR` for `suppressFor`, which may be 0.
import { parse, SchemaError, v } from "../vendor/minischema/index.ts";
import { destinationSchema } from "./destinations.ts";
import { ruleSchema } from "./rules.ts";

const schema = v.object({
    destinations: v.array(destinationSchema),
    rules: v.array(ruleSchema),
    maxLineLength: v.withDefault(v.number(), 4096),
    flushInterval: v.withDefault(v.number(), 1000),
    suppressFor: v.withDefault(v.number(), 0),
});

export type Config = ReturnType<typeof configOf>;

const configOf = (input: unknown) => parse(schema, input);

export class ConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ConfigError";
    }
}

/** The environment variable that overrides a top-level key: `maxLineLength` becomes `RELAY_MAX_LINE_LENGTH`. */
export const envNameOf = (key: string): string => `RELAY_${key.replace(/([A-Z])/g, "_$1").toUpperCase()}`;

const OVERRIDABLE = ["maxLineLength", "flushInterval", "suppressFor"] as const;

export const loadConfig = (text: string, env: Readonly<Record<string, string | undefined>> = {}): Config => {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (error) {
        throw new ConfigError(`the configuration is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    let config: Config;
    try {
        config = configOf(raw);
    } catch (error) {
        if (error instanceof SchemaError) {
            throw new ConfigError(error.issues.join("; "));
        }
        throw error;
    }
    const overrides: Record<string, number> = {};
    for (const key of OVERRIDABLE) {
        const value = env[envNameOf(key)];
        if (value !== undefined) {
            const number = Number(value);
            const floor = key === "suppressFor" ? 0 : 1;
            if (value.trim() === "" || !Number.isFinite(number) || (key === "suppressFor" ? number < 0 : number <= 0)) {
                throw new ConfigError(`${envNameOf(key)} must be a ${floor === 0 ? "number of 0 or more" : "positive number"}`);
            }
            overrides[key] = number;
        }
    }
    const merged = { ...config, ...overrides };
    if (merged.suppressFor < 0) {
        throw new ConfigError("suppressFor must not be negative");
    }
    for (const entry of merged.destinations) {
        if (entry.suppressFor !== undefined && entry.suppressFor < 0) {
            throw new ConfigError(`the destination "${entry.name}" has a negative suppressFor`);
        }
    }
    const known = new Set(merged.destinations.map((entry) => entry.name));
    for (const entry of merged.rules) {
        for (const name of entry.to) {
            if (!known.has(name)) {
                throw new ConfigError(`a rule sends to the destination "${name}", which is not defined`);
            }
        }
    }
    return merged;
};
