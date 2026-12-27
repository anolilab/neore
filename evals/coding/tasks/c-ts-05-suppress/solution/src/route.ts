import type { Config } from "./config.ts";
import { Suppressing, type Destination } from "./destinations.ts";
import { DEFAULT_TEMPLATE, render } from "./format.ts";
import { parseLine } from "./parser.ts";
import { compileRule, type Test } from "./rules.ts";

export interface Stats {
    read: number;
    unparsed: number;
    tooLong: number;
    delivered: number;
    unmatched: number;
    /** Only there when a destination suppresses repeats. */
    suppressed?: number;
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

    constructor(config: Config, destinations: Map<string, Destination>) {
        this.rules = config.rules.map((rule) => ({ test: compileRule(rule.when), to: rule.to, template: rule.template ?? DEFAULT_TEMPLATE }));
        this.destinations = destinations;
        this.maxLineLength = config.maxLineLength;
        if ([...destinations.values()].some((destination) => destination instanceof Suppressing)) {
            this.stats.suppressed = 0;
        }
    }

    /** Routes one line; `now` (milliseconds) is what file destinations flush by. Returns the names of the destinations written to. */
    route(line: string, now: number): string[] {
        this.stats.read += 1;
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
        let matched = false;
        for (const rule of this.rules) {
            if (!rule.test(entry)) {
                continue;
            }
            const text = render(rule.template, entry);
            for (const name of rule.to) {
                const destination = this.destinations.get(name);
                if (destination === undefined) {
                    continue;
                }
                if (destination.write(text, now)) {
                    sent.push(name);
                } else {
                    matched = true;
                    this.stats.suppressed = (this.stats.suppressed ?? 0) + 1;
                }
            }
        }
        if (sent.length === 0 && !matched) {
            this.stats.unmatched += 1;
        } else {
            this.stats.delivered += sent.length;
        }
        return sent;
    }

    close(): void {
        for (const destination of this.destinations.values()) {
            destination.close();
        }
    }
}
