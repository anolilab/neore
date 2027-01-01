import type { Config } from "./config.ts";
import { parseOnError, type Destination, type OnError } from "./destinations.ts";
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
    private readonly policies = new Map<string, OnError>();

    constructor(config: Config, destinations: Map<string, Destination>) {
        this.rules = config.rules.map((rule) => ({ test: compileRule(rule.when), to: rule.to, template: rule.template ?? DEFAULT_TEMPLATE }));
        this.destinations = destinations;
        this.maxLineLength = config.maxLineLength;
        if (config.destinations.some((entry) => entry.onError !== undefined)) {
            this.stats.failed = 0;
        }
        for (const entry of config.destinations) {
            const policy = entry.onError === undefined ? undefined : parseOnError(entry.onError);
            if (policy !== undefined) {
                this.policies.set(entry.name, policy);
            }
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
        for (const rule of this.rules) {
            if (!rule.test(entry)) {
                continue;
            }
            const text = render(rule.template, entry);
            for (const name of rule.to) {
                this.deliver(name, text, now);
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

    /** Writes a line; when the destination throws and has an `onError`, the line is dropped or handed to the fallback. */
    private deliver(name: string, text: string, now: number): void {
        try {
            this.destinations.get(name)?.write(text, now);
        } catch (error) {
            const policy = this.policies.get(name);
            if (policy === undefined) {
                throw error;
            }
            if (policy.kind === "drop") {
                this.stats.delivered -= 1;
                this.stats.failed = (this.stats.failed ?? 0) + 1;
            } else {
                this.deliver(policy.name, text, now);
            }
        }
    }

    close(): void {
        for (const [name, destination] of this.destinations) {
            try {
                destination.close();
            } catch (error) {
                if (!this.policies.has(name)) {
                    throw error;
                }
            }
        }
    }
}
