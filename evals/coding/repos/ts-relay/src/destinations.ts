// Where rendered lines go. A file destination buffers lines and appends them when the buffer has waited `flushInterval` milliseconds (or on `close`).
import type { Config } from "./config.ts";
import { v } from "../vendor/minischema/index.ts";

/** The shape of one destination in the configuration file. */
export const destinationSchema = v.object({
    name: v.string(),
    kind: v.literal("console", "file", "memory"),
    path: v.optional(v.string()),
    flushInterval: v.optional(v.number()),
});

export interface Destination {
    readonly name: string;
    write(line: string, now: number): void;
    close(): void;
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
    private readonly print: (line: string) => void;

    constructor(name: string, print: (line: string) => void) {
        this.name = name;
        this.print = print;
    }

    write(line: string): void {
        this.print(line);
    }

    close(): void {}
}

export type Append = (path: string, text: string) => void;

export class FileDestination implements Destination {
    readonly name: string;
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
            this.flush();
        }
    }

    flush(): void {
        if (this.buffer.length > 0) {
            this.append(this.path, `${this.buffer.join("\n")}\n`);
            this.buffer = [];
        }
    }

    close(): void {
        this.flush();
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
    return out;
};
