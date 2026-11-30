/**
 * A project's memories are the project's alone. A row naming a project and no bot is never the user's own: it enters no
 * user-wide or bot read, no keyword lookup, no compression, no reflection read and no write that matches an existing row of
 * the user's scope (a supersession, a revision, the import's exact-text check, a reflection op).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { getThreadMemoriesForCompression } from "./compress";
import { getActiveMemoriesForUser, reviseExtractedMemory, saveImportedMemoryBatch, saveMemoryBatch, searchMemoriesByKeyword } from "./functions";
import { applyReflectionOps, loadExpiredMemoriesPage, loadReflectionInputs } from "./reflection";
import { sameScope, scopesOf, topScopedHits, USER_SCOPE } from "./retrieve-ranking";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const USER = "user-1";
const PROJECT = "project-1";

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

/** A stored memory of the user's: their own, a bot's, or a project's. */
const insert = async (memory: string, scope: { botId?: string; projectId?: string } = {}, extra: Record<string, unknown> = {}): Promise<string> =>
    await run(
        async (ctx) =>
            await ctx.db.insert("memories", {
                ...scope,
                lastConfirmedAt: Date.now(),
                memory,
                source: "auto",
                type: "context",
                updatedAt: Date.now(),
                userId: USER,
                ...extra,
            }),
    );

const textsOf = (rows: { memory: string }[]): string[] => rows.map((row) => row.memory).toSorted((a, b) => a.localeCompare(b));

describe("a project's memories in the user's reads", () => {
    it("enter no user-wide read, and no bot read that includes the user's own", async () => {
        await insert("likes tea");
        await insert("bot secret", { botId: "bot-a" });
        await insert("deploys through CI only", { projectId: PROJECT });

        const read = async (args: Record<string, unknown>) =>
            textsOf(await run(async (ctx) => await ctx.runQuery(getActiveMemoriesForUser, { userId: USER, ...args })));

        expect(await read({})).toEqual(["likes tea"]);
        expect(await read({ botId: "bot-a", includeUserWide: true })).toEqual(["bot secret", "likes tea"]);
        expect(await read({ botId: "bot-a" })).toEqual(["bot secret"]);
    });

    it("enter no keyword lookup of the user's own", async () => {
        await insert("deploys on Fridays");
        await insert("deploys through CI only", { projectId: PROJECT });

        const result = (await run(
            async (ctx) => await ctx.runQuery(searchMemoriesByKeyword, { terms: [{ code: false, term: "deploys", tokens: ["deploys"] }], userId: USER }),
        )) as {
            hits: unknown[];
        }[];

        expect(textsOf(result.flatMap((lookup) => lookup.hits) as { memory: string }[])).toEqual(["deploys on Fridays"]);
    });

    it("enter no compression or reflection read of the user's own", async () => {
        const threadId = await run(async (ctx) => await ctx.db.insert("threads", { status: "regular", title: "t", userId: USER }));

        await insert("likes tea", {}, { threadId });
        await insert("trip to Rome", {}, { validUntil: "2000-01-01" });
        await insert("deploys through CI only", { projectId: PROJECT }, { threadId, validUntil: "2000-01-01" });

        const compressed = (await run(async (ctx) => await ctx.runQuery(getThreadMemoriesForCompression, { threadId, userId: USER }))) as { memory: string }[];

        expect(textsOf(compressed)).toEqual(["likes tea"]);

        const { memories } = (await run(async (ctx) => await ctx.runQuery(loadReflectionInputs, { now: Date.now(), userId: USER }))) as {
            memories: { text: string }[];
        };

        expect(memories.map((m) => m.text).toSorted((x, y) => x.localeCompare(y))).toEqual(["likes tea", "trip to Rome"]);

        const expired = (await run(
            async (ctx) => await ctx.runQuery(loadExpiredMemoriesPage, { cursor: null, now: Date.now(), timeZone: "UTC", userId: USER }),
        )) as { expired: { text: string }[] };

        expect(expired.expired.map((row) => row.text)).toEqual(["trip to Rome"]);
    });
});

describe("a project's memories in the user's writes", () => {
    it("are not superseded by a fact of the user's own scope", async () => {
        const project = await insert("deploys through CI only", { projectId: PROJECT });

        await run(
            async (ctx) =>
                await ctx.runMutation(saveMemoryBatch, {
                    memories: [
                        {
                            memory: "deploys through CI and by hand",
                            supersedes: project,
                            supersedesBase: "deploys through CI only",
                            type: "context",
                            userId: USER,
                        },
                    ],
                }),
        );

        const row = await run(async (ctx) => await ctx.db.get("memories", project));

        expect(row.supersededBy).toBeUndefined();
    });

    it("are not revised from the user's own scope", async () => {
        const project = await insert("deploys through CI only", { projectId: PROJECT });

        await expect(
            run(
                async (ctx) =>
                    await ctx.runMutation(reviseExtractedMemory, {
                        base: "deploys through CI only",
                        confidence: 90,
                        lastConfirmedAt: 2,
                        memory: "deploys through CI and by hand",
                        memoryId: project,
                        userId: USER,
                    }),
            ),
        ).resolves.toBe(false);
    });

    it("are no exact-text match for the user's own import", async () => {
        const project = await insert("deploys through CI only", { projectId: PROJECT });

        await run(async (ctx) => await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER }));

        const { facts } = (await run(
            async (ctx) =>
                await ctx.runMutation(saveImportedMemoryBatch, {
                    app: "other",
                    confirms: [],
                    facts: [{ memory: "deploys through CI only", type: "context" }],
                    userId: USER,
                }),
        )) as { facts: { memoryId: string | null; status: string }[] };

        // Saved as the user's own, beside the project's row: never "known" as the project's.
        expect(facts[0]?.status).toBe("added");
        expect(facts[0]?.memoryId).not.toBe(project);
    });

    it("are not touched by the user's own reflection ops", async () => {
        const project = await insert("deploys through CI only", { projectId: PROJECT });

        await run(
            async (ctx) => await ctx.runMutation(applyReflectionOps, { ops: [{ byMemoryId: project, kind: "supersede", memoryId: project }], userId: USER }),
        );

        const row = await run(async (ctx) => await ctx.db.get("memories", project));

        expect(row.supersededBy).toBeUndefined();
    });
});

describe(sameScope, () => {
    it("compares the whole pair, and puts a row naming both a bot and a project in no scope", () => {
        expect(sameScope({ projectId: PROJECT }, USER_SCOPE)).toBe(false);
        expect(sameScope({}, USER_SCOPE)).toBe(true);
        expect(sameScope({ botId: "bot-a", projectId: PROJECT }, { botId: "bot-a", projectId: null })).toBe(false);
        expect(topScopedHits([{ projectId: PROJECT }, {}], {})).toStrictEqual([{}]);
        expect(scopesOf({ botId: "bot-a", includeUserWide: true })).toStrictEqual([{ botId: "bot-a", projectId: null }, USER_SCOPE]);
    });
});

const BOT_ONLY_SCOPE = /by_userId_botId|\.botId \?\? (?:undefined|null)\)|botId as string \| undefined\)|!row\.botId\b/u;

describe("the memory reads of a scope", () => {
    const LUNORA_DIR = resolve(import.meta.dirname, "..");
    const sources = (directory: string): string[] =>
        readdirSync(directory, { recursive: true })
            .map(String)
            .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts"))
            .map((name) => join(directory, name));

    it("never use the old bot-only indexes, and never compare a row's scope by its bot alone", () => {
        // The memory module and the memory search tool: the readers of a memory's scope. Threads and triggers name a bot too,
        // but theirs is no memory scope.
        const readers = [...sources(join(LUNORA_DIR, "memory")), join(LUNORA_DIR, "chat", "tools", "search-memory.ts")];
        const offending = readers.filter((file) => BOT_ONLY_SCOPE.test(readFileSync(file, "utf8")));

        expect(offending).toStrictEqual([]);
    });
});
