/**
 * What the generated shard gives a mutation or a query that an ACTION calls: its own `ctx.now`, read when the call begins. Before
 * `@lunora/codegen` alpha.528 the composed context was a copy of the action's, so `ctx.now` was the time the action STARTED, minutes
 * old after a model call, and a stamp or an age check in the called mutation was wrong by that much. Code here reads `ctx.now` in such
 * mutations and queries, so a downgrade would bring the old times back without a single test failing.
 *
 * The shard is a Durable Object that needs its storage engine to run, and the test harness composes contexts by its own code, not the
 * shard's, so neither can show what codegen emitted. This reads what codegen wrote into `_generated/shard.ts` and the codegen that wrote
 * it; the behaviour itself is pinned by lunora's own tests for the same change.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const MIN_CODEGEN_ALPHA = 528;
const ALPHA_NUMBER = /-alpha\.(\d+)$/u;
const MUTATION_CLOCK = /\bnow:\s*\{[^}]*\bvalue:\s*Date\.now\(\)/u;
const QUERY_CLOCK = /\bnow:\s*field\(contextKind === "action" \? Date\.now\(\) : now\)/u;

const shardSource = readFileSync(fileURLToPath(new URL("../_generated/shard.ts", import.meta.url)), "utf8");

/** The context a mutation composed from an action gets: the block that starts at `const composed` and ends at its closing `});`. */
const composedMutationContext = (source: string): string => {
    const start = source.indexOf("const composed: Record<string, unknown> = Object.defineProperties({}, {");
    const end = source.indexOf("\n                            });", start);

    return start === -1 || end === -1 ? "" : source.slice(start, end);
};

/** A mutation composed from an action reads the clock at the call; it does not keep the action's. */
const composedMutationReadsTheClock = (source: string): boolean => MUTATION_CLOCK.test(composedMutationContext(source));

/** A query composed from an action reads the clock at the call; one composed from a mutation shares the mutation's `now`. */
const composedQueryReadsTheClock = (source: string): boolean => QUERY_CLOCK.test(source);

describe("the generated shard", () => {
    it("begins a mutation that an action calls at the time of the call, not at the action's start", () => {
        expect(composedMutationReadsTheClock(shardSource)).toBe(true);
    });

    it("gives a query that an action calls the time of the call, and one a mutation calls the mutation's", () => {
        expect(composedQueryReadsTheClock(shardSource)).toBe(true);
    });

    it("is written by a codegen that does so", () => {
        const manifest = createRequire(import.meta.url).resolve("@lunora/codegen/package.json", { paths: [process.cwd()] });
        const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
        const alpha = Number(ALPHA_NUMBER.exec(version)?.[1] ?? "0");

        expect(alpha, `@lunora/codegen ${version} predates the own \`ctx.now\` of a composed call`).toBeGreaterThanOrEqual(MIN_CODEGEN_ALPHA);
    });
});

describe("the check of the generated shard", () => {
    // The composed contexts as codegen wrote them before alpha.528: a copy of the action's context, its `now` included.
    const before = shardSource
        .split("\n")
        .filter(
            (line, index, lines) =>
                !line.includes("The action can have run for minutes") &&
                !lines[index - 1]?.includes("The action can have run for minutes") &&
                !line.includes('now: field(contextKind === "action"'),
        )
        .join("\n");

    it("fails on a shard that copies the action's `now`", () => {
        expect(before).not.toBe(shardSource);
        expect(composedMutationReadsTheClock(before)).toBe(false);
        expect(composedQueryReadsTheClock(before)).toBe(false);
    });
});
