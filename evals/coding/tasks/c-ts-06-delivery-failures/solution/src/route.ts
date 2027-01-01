import type { Config } from "./config.ts";
import type { Destination } from "./destinations.ts";
import { DEFAULT_TEMPLATE, render } from "./format.ts";
import { parseLine } from "./parser.ts";
import { compileRule, type Test } from "./rules.ts";

export interface Stats {
    read: number;
    unparsed: number;
    tooLong: number;
    delivered: number;
    unmatched: number;
    /** Only there when a destination has an `onError`. */
    failed?: number;
}

interface CompiledRule {
    readonly test: Test;
    readonly to: readonly string[];
    readonly template: string;
}

/** Sends each line to the destinations of every rule that matches it. */
export class Router {
    readonly stats: Stats = { read: 0, unparsed: 0, tooLong: 0, delivered: 0, unmatched: 0 };
    private readonly rules: CompiledRule[];
    private readonly destinations: Map<string, Destination>;
    private readonly maxLineLength: number;
    private lastNow = 0;

    constructor(config: Config, destinations: Map<string, Destination>) {
        this.rules = config.rules.map((rule) => ({ test: compileRule(rule.when), to: rule.to, template: rule.template ?? DEFAULT_TEMPLATE }));
        this.destinations = destinations;
        this.maxLineLength = config.maxLineLength;
        if (config.destinations.some((entry) => entry.onError !== undefined)) {
            this.stats.failed = 0;
        }
        for (const destination of destinations.values()) {
            destination.discarded = (count) => {
                this.stats.delivered -= count;
                this.stats.failed = (this.stats.failed ?? 0) + count;
            };
        }
    }

    /** Routes one line; `now` (milliseconds) is what file destinations flush by. Returns the names of the destinations written to. */
    route(line: string, now: number): string[] {
        this.stats.read += 1;
        this.lastNow = now;
        if (line.length > this.maxLineLength) {
            this.stats.tooLong += 1;
            return [];
        }
        const entry = parseLine(line);
        if (entry === undefined) {
            this.stats.unparsed += 1;
            return [];
        }
        const sent: string[] = [];
        for (const rule of this.rules) {
            if (!rule.test(entry)) {
                continue;
            }
            const text = render(rule.template, entry);
            for (const name of rule.to) {
                this.destinations.get(name)?.write(text, now);
                sent.push(name);
            }
        }
        if (sent.length === 0) {
            this.stats.unmatched += 1;
        } else {
            this.stats.delivered += sent.length;
        }
        return sent;
    }

    /** Closes every destination; a destination that hands lines to a fallback while closing is closed again after the fallback, so nothing stays in a buffer. */
    close(): void {
        for (let pass = 0; pass < this.destinations.size; pass += 1) {
            for (const destination of this.destinations.values()) {
                destination.close(this.lastNow);
            }
        }
    }
}
