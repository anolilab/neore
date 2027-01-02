/**
 * What neore's own generated shard gives a mutation or a query that an ACTION calls: its own `ctx.now`, read when the call begins.
 * Before `@lunora/codegen` alpha.528 the composed context was a copy of the action's, so `ctx.now` was the time the action STARTED,
 * minutes old after a model call, and a stamp or an age check in the called mutation was wrong by that much. Code here reads `ctx.now`
 * in such mutations and queries, so a downgrade would bring the old times back without a test failing, unless this one does.
 *
 * This drives the REAL dispatch of `_generated/shard.ts` (`handleRpc`) over an in-memory `node:sqlite` database, with a few procedures
 * put into the generated function map, as lunora's own test of the same change does. The test harness (`@lunora/testing`) composes
 * contexts by its own code, so it cannot show what the shard does.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { LUNORA_FUNCTIONS } from "../_generated/functions";
import { createShardDO } from "../_generated/shard";

interface TestContext {
    now: number;
    runMutation: (reference: { __lunoraRef: string }, args: Record<string, unknown>) => Promise<unknown>;
    runQuery: (reference: { __lunoraRef: string }, args: Record<string, unknown>) => Promise<unknown>;
}

const MIN_CODEGEN_ALPHA = 528;
const ALPHA_NUMBER = /-alpha\.(\d+)$/u;
const START = 1_700_000_000_000;
const TEN_MINUTES = 600_000;
const PREFIX = "shardClockGuard";

/** `storage.sql.exec` over a `node:sqlite` database, returning the cursor shape the shard reads. */
const sqliteExec =
    (database: DatabaseSync) =>
    (query: string, ...parameters: unknown[]) => {
        const rows = database.prepare(query).all(...(parameters as never[])) as unknown[];

        return { one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator](), toArray: () => rows };
    };

const createShard = (): { handleRpc: (path: string, args: Record<string, unknown>) => Promise<unknown> } => {
    const ShardClass = createShardDO({});

    return new ShardClass(
        {
            acceptWebSocket: () => undefined,
            getWebSockets: () => [],
            id: { name: "shard-a" },
            storage: { sql: { exec: sqliteExec(new DatabaseSync(":memory:")) } },
        } as never,
        {},
    );
};

const functions = LUNORA_FUNCTIONS as unknown as Record<string, unknown>;
const registered: string[] = [];

const register = (name: string, kind: "action" | "mutation" | "query", handler: (ctx: TestContext) => unknown): void => {
    const path = `${PREFIX}:${name}`;

    functions[path] = { args: {}, handler, kind };
    registered.push(path);
};

const ref = (name: string) => {
    return { __lunoraRef: `${PREFIX}:${name}` };
};

const passTenMinutes = (): void => {
    vi.setSystemTime(Date.now() + TEN_MINUTES);
};

describe("the generated shard", () => {
    beforeAll(() => {
        register("query", "query", (ctx) => ctx.now);
        register("queryOfQuery", "query", async (ctx) => await ctx.runQuery(ref("query"), {}));
        register("mutation", "mutation", (ctx) => ctx.now);

        for (const [name, target, run] of [
            ["actionRunsMutation", "mutation", "runMutation"],
            ["actionRunsQuery", "query", "runQuery"],
            ["actionRunsNestedQuery", "queryOfQuery", "runQuery"],
        ] as const) {
            register(name, "action", async (ctx) => {
                const before = await ctx[run](ref(target), {});

                passTenMinutes();

                return { after: await ctx[run](ref(target), {}), before, own: ctx.now };
            });
        }

        register("mutationRunsBoth", "mutation", async (ctx) => {
            passTenMinutes();

            return { mutation: await ctx.runMutation(ref("mutation"), {}), own: ctx.now, query: await ctx.runQuery(ref("query"), {}) };
        });
    });

    afterAll(() => {
        for (const path of registered) {
            delete functions[path];
        }
    });

    beforeEach(() => {
        vi.useFakeTimers({ now: START, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it.each(["actionRunsMutation", "actionRunsQuery", "actionRunsNestedQuery"])(
        "begins what an action calls when the action calls it, not when the action began: %s",
        async (name) => {
            await expect(createShard().handleRpc(`${PREFIX}:${name}`, {})).resolves.toStrictEqual({ after: START + TEN_MINUTES, before: START, own: START });
        },
    );

    it("keeps what a mutation composes at the mutation's own instant", async () => {
        await expect(createShard().handleRpc(`${PREFIX}:mutationRunsBoth`, {})).resolves.toStrictEqual({ mutation: START, own: START, query: START });
    });
});

describe("the codegen that wrote the shard", () => {
    it("is one that does so", () => {
        const manifest = createRequire(import.meta.url).resolve("@lunora/codegen/package.json", { paths: [process.cwd()] });
        const { version } = JSON.parse(readFileSync(manifest, "utf8")) as { version: string };
        const alpha = Number(ALPHA_NUMBER.exec(version)?.[1] ?? "0");

        expect(alpha, `@lunora/codegen ${version} predates the own \`ctx.now\` of a composed call`).toBeGreaterThanOrEqual(MIN_CODEGEN_ALPHA);
    });
});
