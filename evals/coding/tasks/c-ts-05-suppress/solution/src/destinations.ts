// Where rendered lines go. A file destination buffers lines and appends them when the buffer has waited `flushInterval` milliseconds (or on `close`).
import type { Config } from "./config.ts";
import { v } from "../vendor/minischema/index.ts";

/** The shape of one destination in the configuration file. */
export const destinationSchema = v.object({
    name: v.string(),
    kind: v.literal("console", "file", "memory"),
    path: v.optional(v.string()),
    flushInterval: v.optional(v.number()),
    suppressFor: v.optional(v.number()),
});

export interface Destination {
    readonly name: string;
    /** Writes the line and returns true, or leaves it out (a repeat inside its window) and returns false. */
    write(line: string, now: number): boolean;
    close(): void;
}

export class MemoryDestination implements Destination {
    readonly name: string;
    readonly lines: string[] = [];

    constructor(name: string) {
        this.name = name;
    }

    write(line: string): boolean {
        this.lines.push(line);
        return true;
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

    write(line: string): boolean {
        this.print(line);
        return true;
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

    write(line: string, now: number): boolean {
        if (this.buffer.length === 0) {
            this.firstAt = now;
        }
        this.buffer.push(line);
        if (now - this.firstAt >= this.flushInterval) {
            this.flush();
        }
        return true;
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

const REMEMBERED = 1000;

/** Leaves out a line that this destination wrote less than `window` milliseconds ago; the first line written after a window says how many were left out. */
export class Suppressing implements Destination {
    readonly name: string;
    suppressed = 0;
    private readonly inner: Destination;
    private readonly window: number;
    private readonly seen = new Map<string, { at: number; hidden: number }>();

    constructor(inner: Destination, window: number) {
        this.name = inner.name;
        this.inner = inner;
        this.window = window;
    }

    write(line: string, now: number): boolean {
        const before = this.seen.get(line);
        if (before !== undefined && now - before.at < this.window) {
            before.hidden += 1;
            this.suppressed += 1;
            return false;
        }
        this.seen.delete(line);
        this.seen.set(line, { at: now, hidden: 0 });
        if (this.seen.size > REMEMBERED) {
            const oldest = this.seen.keys().next().value;
            if (oldest !== undefined) {
                this.seen.delete(oldest);
            }
        }
        this.inner.write(before !== undefined && before.hidden > 0 ? `${line} (+${before.hidden} suppressed)` : line, now);
        return true;
    }

    close(): void {
        for (const [text, entry] of this.seen) {
            if (entry.hidden > 0) {
                this.inner.write(`${text} (+${entry.hidden} suppressed)`, entry.at);
                entry.hidden = 0;
            }
        }
        this.inner.close();
    }
}

export interface Outputs {
    append: Append;
    print: (line: string) => void;
}

/** The destinations a configuration names. A file destination without its own `flushInterval` uses the top-level one; a destination without its own `suppressFor` uses the top-level one. */
export const buildDestinations = (config: Config, outputs: Outputs): Map<string, Destination> => {
    const out = new Map<string, Destination>();
    for (const entry of config.destinations) {
        let destination: Destination;
        if (entry.kind === "memory") {
            destination = new MemoryDestination(entry.name);
        } else if (entry.kind === "console") {
            destination = new ConsoleDestination(entry.name, outputs.print);
        } else {
            if (entry.path === undefined) {
                throw new Error(`the file destination "${entry.name}" needs a path`);
            }
            destination = new FileDestination(entry.name, entry.path, outputs.append, entry.flushInterval ?? config.flushInterval);
        }
        const window = entry.suppressFor ?? config.suppressFor;
        out.set(entry.name, window > 0 ? new Suppressing(destination, window) : destination);
    }
    return out;
};
