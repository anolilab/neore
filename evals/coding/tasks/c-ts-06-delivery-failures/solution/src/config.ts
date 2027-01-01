// The configuration file is JSON, checked against the schema below with the vendored minischema library.
//
//   { "destinations": [{ "name": "errors", "kind": "file", "path": "errors.log", "flushInterval": 500 }],
//     "rules": [{ "when": "level>=error", "to": ["errors"] }] }
//
// Environment variables override the top-level numbers: `RELAY_` and the key in capitals with underscores (`RELAY_MAX_LINE_LENGTH`, `RELAY_FLUSH_INTERVAL`).
// The flush interval variable sets the default of every destination that does not name its own.
import { parse, SchemaError, v } from "../vendor/minischema/index.ts";
import { destinationSchema, parseOnError } from "./destinations.ts";
import { ruleSchema } from "./rules.ts";

const schema = v.object({
    destinations: v.array(destinationSchema),
    rules: v.array(ruleSchema),
    maxLineLength: v.withDefault(v.number(), 4096),
    flushInterval: v.withDefault(v.number(), 1000),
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

const OVERRIDABLE = ["maxLineLength", "flushInterval"] as const;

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
            if (!Number.isFinite(number) || number <= 0) {
                throw new ConfigError(`${envNameOf(key)} must be a positive number`);
            }
            overrides[key] = number;
        }
    }
    const merged = { ...config, ...overrides };
    const known = new Set(merged.destinations.map((entry) => entry.name));
    for (const entry of merged.rules) {
        for (const name of entry.to) {
            if (!known.has(name)) {
                throw new ConfigError(`a rule sends to the destination "${name}", which is not defined`);
            }
        }
    }
    checkOnError(merged.destinations);
    return merged;
};

const checkOnError = (destinations: Config["destinations"]): void => {
    const byName = new Map(destinations.map((entry) => [entry.name, entry]));
    const next = new Map<string, string>();
    for (const entry of destinations) {
        if (entry.onError === undefined) {
            continue;
        }
        const policy = parseOnError(entry.onError);
        if (policy === undefined) {
            throw new ConfigError(`the destination "${entry.name}": onError must be "drop" or "fallback:<name>"`);
        }
        if (policy.kind === "fallback") {
            const target = byName.get(policy.name);
            if (target === undefined) {
                throw new ConfigError(`the destination "${entry.name}": onError falls back to the destination "${policy.name}", which is not defined`);
            }
            if (target.kind !== "memory" && target.onError === undefined) {
                throw new ConfigError(`the destination "${policy.name}" is the fallback of "${entry.name}" and needs an onError of its own`);
            }
            next.set(entry.name, policy.name);
        }
    }
    for (const entry of destinations) {
        const path = [entry.name];
        for (let current = next.get(entry.name); current !== undefined && !path.slice(1).includes(current); current = next.get(current)) {
            path.push(current);
            if (current === entry.name) {
                throw new ConfigError(`onError forms a cycle: ${path.join(" -> ")}`);
            }
        }
    }
};
