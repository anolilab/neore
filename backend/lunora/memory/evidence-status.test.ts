/**
 * The evidence status: the pure rules, and the writes that count a memory's sources (a confirmation, an import, a
 * reflection merge) so a repeat from the same source never makes a row confirmed.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { evidenceStatusOf, importSourceKey, mergedSourceKeys, sourceKeysWith } from "./evidence-status";
import { confirmMemories, listUserMemories, saveImportedMemoryBatch, saveMemoryBatch, updateMemory } from "./functions";
import { applyReflectionOps } from "./reflection";

const { registry } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const MINUTE = 60_000;
const USER_KEY_RE = /^u:/u;
/** Every fixture row carries counted sources, so the status never reads this time; it only fills the columns. */
const SAVED_AT = Date.UTC(2026, 10, 1);

describe(evidenceStatusOf, () => {
    const row = (fields: Record<string, unknown>) => {
        return { _creationTime: 1000, _id: "r1", lastConfirmedAt: 1000, ...fields };
    };

    it.each([
        ["a fact the person asked to remember", row({ source: "requested" }), "stated"],
        ["a fact the person wrote", row({ source: "manual" }), "stated"],
        ["a fact backed by a typed quote", row({ evidence: { quote: "I ski" }, source: "auto" }), "stated"],
        ["one counted source", row({ source: "imported", sourceKeys: ["import:chatgpt"] }), "mentionedOnce"],
        ["two counted sources", row({ source: "imported", sourceKeys: ["import:chatgpt", "import:claude"] }), "confirmed"],
        ["an older row never confirmed since its save", row({ lastConfirmedAt: 1000 + 1000, source: "auto" }), "mentionedOnce"],
        ["an older row confirmed after its save, by sources nobody counted", row({ lastConfirmedAt: 1000 + 10 * MINUTE, source: "auto" }), undefined],
        ["an older row with no confirmation time", row({ lastConfirmedAt: undefined, source: "auto" }), undefined],
        ["a summary saved without counted sources", row({ source: "compressed" }), undefined],
    ])("reads %s", (_label, input, status) => {
        expect(evidenceStatusOf(input)).toBe(status);
    });

    it("keeps an older row confirmed before sources were counted from reading as mentioned once once a key is added", () => {
        const confirmedBefore = row({ importedFrom: "chatgpt", lastConfirmedAt: 1000 + 10 * MINUTE, source: "imported" });

        expect(evidenceStatusOf({ ...confirmedBefore, sourceKeys: sourceKeysWith(confirmedBefore, "import:chatgpt") })).toBe("confirmed");
    });

    it("keeps two older imports of no named app apart when they are folded into one row", () => {
        const older = { _creationTime: 1000, lastConfirmedAt: 1000, source: "imported" };

        expect(
            mergedSourceKeys([
                { ...older, _id: "a", importedFrom: "other" },
                { ...older, _id: "b" },
            ]),
        ).toHaveLength(2);
    });

    it("counts each import of no named app as its own source, and a named app's once", () => {
        expect(importSourceKey("other", "file-1")).not.toBe(importSourceKey("other", "file-2"));
        expect(importSourceKey("chatgpt", "paste-1")).toBe(importSourceKey("chatgpt", "paste-2"));
    });
});

describe("counting sources", () => {
    let harness: ReturnType<typeof lunoraTest>;
    let USER: string;

    beforeAll(async () => {
        registerModule(registry, "memory_functions", await import("./functions"));
    });

    beforeEach(async () => {
        harness = lunoraTest(schema as never);
        USER = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 });

            await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: id });

            return id;
        });
    });

    afterEach(() => {
        harness.close();
    });

    const insert = async (fields: Record<string, unknown>): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("memories", {
                    lastConfirmedAt: SAVED_AT,
                    memory: "The user skis",
                    type: "preference",
                    updatedAt: SAVED_AT,
                    userId: USER,
                    ...fields,
                }),
        );
    const keysOf = async (id: string): Promise<string[] | undefined> => {
        const row = await harness.run(async (ctx: any) => await ctx.db.get("memories", id));

        return row?.sourceKeys;
    };
    const importSave = async (app: string, base: string, memoryId: string, importId = "import-1") =>
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(saveImportedMemoryBatch, {
                    app,
                    confirms: [{ base, memory: base, memoryId, type: "preference" }],
                    facts: [],
                    importId,
                    userId: USER,
                }),
        );

    it("counts a restatement from another message, and not the same message twice", async () => {
        expect.assertions(2);

        const id = await insert({ evidence: { messageId: "m1", quote: "I ski" }, sourceKeys: ["m:m1"] });
        const confirm = async (messageId: string) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(confirmMemories, {
                        confirms: [{ base: "The user skis", evidence: { messageId, quote: "I ski" }, memoryId: id }],
                        userId: USER,
                    }),
            );

        await confirm("m1");

        expect(await keysOf(id)).toStrictEqual(["m:m1"]);

        await confirm("m2");

        expect(await keysOf(id)).toStrictEqual(["m:m1", "m:m2"]);
    });

    it("lists an imported line as mentioned once until another app confirms it, however often the same app repeats it", async () => {
        expect.assertions(3);

        const base = "The user skis";
        const id = await insert({ importedFrom: "chatgpt", source: "imported", sourceKeys: ["import:chatgpt"] });
        const status = async () => {
            const rows = await harness.withIdentity({ userId: USER } as never).query(listUserMemories, {});

            return rows.find((m: any) => m._id === id)?.status;
        };

        expect(await status()).toBe("mentionedOnce");

        await importSave("chatgpt", base, id);

        expect(await status()).toBe("mentionedOnce");

        await importSave("claude", base, id);

        expect(await status()).toBe("confirmed");
    });

    it("counts the batches of one file as one source, and a second file as another", async () => {
        expect.assertions(2);

        const id = await insert({ importedFrom: "other", source: "imported", sourceKeys: ["import:other@file-1"] });

        await importSave("other", "The user skis", id, "file-1");

        expect(await keysOf(id)).toStrictEqual(["import:other@file-1"]);

        await importSave("other", "The user skis", id, "file-2");

        expect(await keysOf(id)).toStrictEqual(["import:other@file-1", "import:other@file-2"]);
    });

    it("backs a compression summary that names no source by the rows the compression read", async () => {
        expect.assertions(1);

        const first = await insert({ importedFrom: "chatgpt", memory: "The user likes tea", source: "imported", sourceKeys: ["import:chatgpt"] });
        const second = await insert({ importedFrom: "claude", memory: "The user likes coffee", source: "imported", sourceKeys: ["import:claude"] });
        const [summary] = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(saveMemoryBatch, {
                    compressedFrom: [first, second],
                    memories: [{ memory: "The user likes tea and coffee", source: "compressed", type: "preference", userId: USER }],
                }),
        );

        expect(await keysOf(summary)).toStrictEqual(["import:chatgpt", "import:claude"]);
    });

    it("backs a summary by none of its named sources once each has changed since it was written", async () => {
        expect.assertions(1);

        const first = await insert({ importedFrom: "chatgpt", memory: "The user likes tea", source: "imported", sourceKeys: ["import:chatgpt"] });
        const second = await insert({ importedFrom: "claude", memory: "The user likes coffee", source: "imported", sourceKeys: ["import:claude"] });
        const [summary] = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(saveMemoryBatch, {
                    compressedFrom: [first, second],
                    memories: [
                        {
                            evidenceFrom: [
                                { id: first, memory: "The user liked tea" },
                                { id: second, memory: "The user liked coffee" },
                            ],
                            memory: "The user likes tea and coffee",
                            source: "compressed",
                            type: "preference",
                            userId: USER,
                        },
                    ],
                }),
        );

        expect(await keysOf(summary)).toBeUndefined();
    });

    it("drops the sources of the old wording when the person rewrites a memory", async () => {
        expect.assertions(1);

        const id = await insert({ importedFrom: "chatgpt", source: "imported", sourceKeys: ["import:chatgpt", "import:claude"] });

        await harness.withIdentity({ userId: USER } as never).mutation(updateMemory, { memory: "The user skis every winter", memoryId: id });

        expect(await keysOf(id)).toStrictEqual([expect.stringMatching(USER_KEY_RE)]);
    });

    it("hands a merged row's sources to the survivor, and a contradicted row's to no one", async () => {
        expect.assertions(2);

        const survivor = await insert({ importedFrom: "chatgpt", source: "imported", sourceKeys: ["import:chatgpt"] });
        const absorbed = await insert({ importedFrom: "claude", source: "imported", sourceKeys: ["import:claude"] });
        const newer = await insert({ importedFrom: "gemini", memory: "The user snowboards", source: "imported", sourceKeys: ["import:gemini"] });
        const older = await insert({ importedFrom: "other", memory: "The user skis badly", source: "imported", sourceKeys: ["import:other"] });

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(applyReflectionOps, {
                    ops: [
                        { byMemoryId: survivor, kind: "supersede", memoryId: absorbed, merge: true },
                        { byMemoryId: newer, kind: "supersede", memoryId: older },
                    ],
                    userId: USER,
                }),
        );

        expect(await keysOf(survivor)).toStrictEqual(["import:chatgpt", "import:claude"]);
        expect(await keysOf(newer)).toStrictEqual(["import:gemini"]);
    });
});
