// The configuration file is JSON, checked against the schema below with the vendored minischema library.
//
//   { "destinations": [{ "name": "errors", "kind": "file", "path": "errors.log", "flushInterval": 500 }],
//     "rules": [{ "when": "level>=error", "to": ["errors"] }] }
//
// Environment variables override the top-level numbers: `RELAY_` and the key in capitals with underscores (`RELAY_MAX_LINE_LENGTH`, `RELAY_FLUSH_INTERVAL`).
// The flush interval variable sets the default of every destination that does not name its own.
import { type Infer, s } from "../vendor/minischema/index.ts";
import { destinationSchema } from "./destinations.ts";
import { ruleSchema } from "./rules.ts";

const schema = s.object({
    destinations: s.array(destinationSchema),
    rules: s.array(ruleSchema),
    maxLineLength: s.number().default(4096),
    flushInterval: s.number().default(1000),
});

export type Config = Infer<typeof schema>;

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
    const checked = schema.safeParse(raw);
    if (!checked.ok) {
        throw new ConfigError(checked.issues.join("; "));
    }
    const config = checked.value;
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
    return merged;
};
