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
  --help          show this text

top-level settings that the environment can override:
  maxLineLength   longest line accepted, in characters (RELAY_MAX_LINE_LENGTH)
  flushInterval   milliseconds a file destination buffers lines before it writes (RELAY_FLUSH_INTERVAL)

exit codes:
  0 every line was written or handled
  1 the configuration is wrong
  2 the arguments are wrong
  3 lines were not written: a destination with onError drop failed them
`;

/** Runs the program and returns its exit code. */
export const run = (argv: readonly string[], io: Io): number => {
    let configPath: string | undefined;
    let inputPath: string | undefined;
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === "--help") {
            io.print(HELP.trimEnd());
            return 0;
        }
        if (arg === "--config" || arg === "--input") {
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
                router.route(line, io.now());
            }
        }
        router.close();
        io.print(JSON.stringify(router.stats));
        const failed = router.stats.failed ?? 0;
        if (failed > 0) {
            io.error(`relay: ${failed} ${failed === 1 ? "line" : "lines"} not written`);
            return 3;
        }
        return 0;
    } catch (error) {
        if (error instanceof ConfigError) {
            io.error(`relay: ${error.message}`);
            return 1;
        }
        throw error;
    }
};
