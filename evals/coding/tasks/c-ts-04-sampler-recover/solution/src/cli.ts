// `relay --config FILE [--input FILE]`: reads log lines (from the input file, or the standard input) and routes them by the configuration.
//
// The program's own parts (reading files, the clock) are passed in, so tests can run it without a disk.
import { buildDestinations, type Outputs } from "./destinations.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { Router } from "./route.ts";

export interface Io extends Outputs {
    readFile(path: string): string;
    stdin(): string;
    env: Readonly<Record<string, string | undefined>>;
    now(): number;
    error(line: string): void;
}

export const HELP = `usage: relay --config FILE [--input FILE]

Routes structured log lines (key=value pairs) to the destinations of the configuration.

options:
  --config FILE   the configuration (JSON); see docs/config.md
  --input FILE    read lines from FILE instead of the standard input
  --dry-run       also print each input line with the destinations it went to
  --help          show this text

top-level settings that the environment can override:
  maxLineLength   longest line accepted, in characters (RELAY_MAX_LINE_LENGTH)
  flushInterval   milliseconds a file destination buffers lines before it writes (RELAY_FLUSH_INTERVAL)
`;

/** Runs the program and returns its exit code. */
export const run = (argv: readonly string[], io: Io): number => {
    let configPath: string | undefined;
    let inputPath: string | undefined;
    let dryRun = false;
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "--help") {
            io.print(HELP.trimEnd());
            return 0;
        }
        if (arg === "--dry-run") {
            dryRun = true;
        } else if (arg === "--config" || arg === "--input") {
            const value = argv[index + 1];
            if (value === undefined) {
                io.error(`${arg} needs a value`);
                return 2;
            }
            if (arg === "--config") {
                configPath = value;
            } else {
                inputPath = value;
            }
            index += 1;
        } else {
            io.error(`unexpected argument ${String(arg)}`);
            return 2;
        }
    }
    if (configPath === undefined) {
        io.error("--config is required");
        return 2;
    }
    try {
        const config = loadConfig(io.readFile(configPath), io.env);
        const router = new Router(config, buildDestinations(config, io));
        const text = inputPath === undefined ? io.stdin() : io.readFile(inputPath);
        for (const line of text.split("\n")) {
            if (line.trim() !== "") {
                const sent = router.route(line, io.now());
                if (dryRun) {
                    io.print(`${line} -> ${sent.length === 0 ? "(nowhere)" : sent.join(", ")}`);
                }
            }
        }
        router.close();
        io.print(JSON.stringify(router.stats));
        return 0;
    } catch (error) {
        if (error instanceof ConfigError) {
            io.error(`relay: ${error.message}`);
            return 1;
        }
        throw error;
    }
};
