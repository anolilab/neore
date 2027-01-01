// Where rendered lines go. A file destination buffers lines and appends them when the buffer has waited `flushInterval` milliseconds (or on `close`).
// A destination with an `onError` hands the lines it could not write to `failed`, which drops them or gives them to another destination.
import type { Config } from "./config.ts";
import { v } from "../vendor/minischema/index.ts";

/** The shape of one destination in the configuration file. */
export const destinationSchema = v.object({
    name: v.string(),
    kind: v.literal("console", "file", "memory"),
    path: v.optional(v.string()),
    flushInterval: v.optional(v.number()),
    onError: v.optional(v.string()),
});

export type OnError = { kind: "drop" } | { kind: "fallback"; name: string };

/** `drop` or `fallback:<name>`; anything else is `undefined`. */
export const parseOnError = (value: string): OnError | undefined => {
    if (value === "drop") {
        return { kind: "drop" };
    }
    if (value.startsWith("fallback:") && value.length > "fallback:".length) {
        return { kind: "fallback", name: value.slice("fallback:".length) };
    }
    return undefined;
};

/** What becomes of lines a destination could not write. */
export type Failed = (lines: string[], now: number) => void;

export interface Destination {
    readonly name: string;
    write(line: string, now: number): void;
    close(now?: number): void;
    /** Set for a destination with an `onError`. */
    failed?: Failed;
    /** Set by the router: how many lines were discarded for good. */
    discarded?: (count: number) => void;
}

export class MemoryDestination implements Destination {
    readonly name: string;
    readonly lines: string[] = [];

    constructor(name: string) {
        this.name = name;
    }

    write(line: string): void {
        this.lines.push(line);
    }

    close(): void {}
}

export class ConsoleDestination implements Destination {
    readonly name: string;
    failed?: Failed;
    private readonly print: (line: string) => void;

    constructor(name: string, print: (line: string) => void) {
        this.name = name;
        this.print = print;
    }

    write(line: string, now: number): void {
        try {
            this.print(line);
        } catch (error) {
            if (this.failed === undefined) {
                throw error;
            }
            this.failed([line], now);
        }
    }

    close(): void {}
}

export type Append = (path: string, text: string) => void;

export class FileDestination implements Destination {
    readonly name: string;
    failed?: Failed;
    private readonly path: string;
    private readonly append: Append;
    private readonly flushInterval: number;
    private buffer: string[] = [];
    private firstAt = 0;

    constructor(name: string, path: string, append: Append, flushInterval: number) {
        this.name = name;
        this.path = path;
        this.append = append;
        this.flushInterval = flushInterval;
    }

    write(line: string, now: number): void {
        if (this.buffer.length === 0) {
            this.firstAt = now;
        }
        this.buffer.push(line);
        if (now - this.firstAt >= this.flushInterval) {
            this.flush(now);
        }
    }

    flush(now = this.firstAt): void {
        if (this.buffer.length === 0) {
            return;
        }
        const lines = this.buffer;
        try {
            this.append(this.path, `${lines.join("\n")}\n`);
        } catch (error) {
            if (this.failed === undefined) {
                throw error;
            }
            this.buffer = [];
            this.failed(lines, now);
            return;
        }
        this.buffer = [];
    }

    close(now?: number): void {
        this.flush(now);
    }
}

export interface Outputs {
    append: Append;
    print: (line: string) => void;
}

/** The destinations a configuration names. A file destination without its own `flushInterval` uses the top-level one. */
export const buildDestinations = (config: Config, outputs: Outputs): Map<string, Destination> => {
    const out = new Map<string, Destination>();
    for (const entry of config.destinations) {
        if (entry.kind === "memory") {
            out.set(entry.name, new MemoryDestination(entry.name));
        } else if (entry.kind === "console") {
            out.set(entry.name, new ConsoleDestination(entry.name, outputs.print));
        } else {
            if (entry.path === undefined) {
                throw new Error(`the file destination "${entry.name}" needs a path`);
            }
            out.set(entry.name, new FileDestination(entry.name, entry.path, outputs.append, entry.flushInterval ?? config.flushInterval));
        }
    }
    for (const entry of config.destinations) {
        const policy = entry.onError === undefined ? undefined : parseOnError(entry.onError);
        const destination = out.get(entry.name);
        if (policy === undefined || destination === undefined) {
            continue;
        }
        if (policy.kind === "drop") {
            destination.failed = (lines) => destination.discarded?.(lines.length);
        } else {
            destination.failed = (lines, now) => {
                const target = out.get(policy.name);
                for (const line of lines) {
                    target?.write(line, now);
                }
            };
        }
    }
    return out;
};
