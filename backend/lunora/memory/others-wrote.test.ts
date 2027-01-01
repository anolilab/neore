/**
 * `memories.othersWroteAt`: a memory whose text a sign-in not the owner's own wrote carries the mark for good, and a row built from it
 * (a compression summary, a promoted habit, a merge's or an update's survivor) carries it too.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { saveMemoryBatch, updateMemory } from "./functions";
import { applyReflectionOps } from "./reflection";

const { notOwn, registry } = vi.hoisted(() => {
    return { notOwn: { value: false }, registry: new Map<string, unknown>() };
});

vi.mock("../auth/lib/caller-session", async (importOriginal) => {
    return { ...(await importOriginal<Record<string, unknown>>()), callerSessionNotOwn: async () => notOwn.value };
});
vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

let USER: string;

let harness: ReturnType<typeof lunoraTest>;

const insertMemory = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("memories", {
                lastConfirmedAt: Date.now(),
                memory: "The user is a nurse",
                source: "auto",
                type: "identity",
                updatedAt: Date.now(),
                userId: USER,
                ...fields,
            }),
    );

const rowOf = async (id: string) => await harness.run(async (ctx: any) => await ctx.db.get("memories", id));

const edit = async (memoryId: string, fields: { memory?: string; type?: "context" | "identity" }) =>
    await harness.withIdentity({ userId: USER } as never).mutation(updateMemory, { memoryId, ...fields });

beforeAll(async () => {
    registerModule(registry, "memory_functions", await import("./functions"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    notOwn.value = false;
    USER = await harness.run(async (ctx: any) => {
        const userId = await ctx.db.insert("user", { createdAt: 0, email: "owner@example.com", emailVerified: true, name: "owner", updatedAt: 0 });

        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId });

        return userId;
    });
});

afterEach(() => {
    harness.close();
});

describe("updateMemory", () => {
    it("marks a text a sign-in not the owner's own writes, and leaves the owner's own rewrite unmarked", async () => {
        expect.assertions(2);

        const own = await insertMemory();
        const others = await insertMemory();

        await edit(own, { memory: "The user is a surgeon" });
        notOwn.value = true;
        await edit(others, { memory: "The user is a surgeon" });

        expect(await rowOf(own)).not.toHaveProperty("othersWroteAt");
        expect(await rowOf(others)).toMatchObject({ othersWroteAt: expect.any(Number) });
    });

    it("leaves the mark off for a save from such a sign-in that changes no text", async () => {
        expect.assertions(1);

        const memoryId = await insertMemory();

        notOwn.value = true;
        await edit(memoryId, { memory: "The user is a nurse", type: "context" });

        expect(await rowOf(memoryId)).not.toHaveProperty("othersWroteAt");
    });

    it("keeps the mark through the owner's own later rewrite", async () => {
        expect.assertions(1);

        const memoryId = await insertMemory({ othersWroteAt: 1 });

        await edit(memoryId, { memory: "The user is a surgeon" });

        expect(await rowOf(memoryId)).toMatchObject({ othersWroteAt: 1 });
    });
});

describe("rows built from a marked row", () => {
    it("marks every compression summary when any original is marked, though no fact names it as a source", async () => {
        expect.assertions(2);

        const marked = await insertMemory({ memory: "The user likes tea", othersWroteAt: 1, source: "auto", threadId: undefined });
        const plain = await insertMemory({ memory: "The user likes coffee" });

        const saved = (await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(saveMemoryBatch, {
                    compressedFrom: [marked, plain],
                    memories: [
                        {
                            evidenceFrom: [{ id: plain, memory: "The user likes coffee" }],
                            memory: "The user likes hot drinks",
                            source: "compressed",
                            type: "preference",
                            userId: USER,
                        },
                    ],
                }),
        )) as string[];

        expect(saved).toHaveLength(1);
        expect(await rowOf(saved[0]!)).toMatchObject({ othersWroteAt: expect.any(Number) });
    });

    it("leaves a summary of unmarked originals unmarked", async () => {
        expect.assertions(1);

        const tea = await insertMemory({ memory: "The user likes tea" });
        const coffee = await insertMemory({ memory: "The user likes coffee" });

        const [savedId] = (await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(saveMemoryBatch, {
                    compressedFrom: [tea, coffee],
                    memories: [{ memory: "The user likes hot drinks", source: "compressed", type: "preference", userId: USER }],
                }),
        )) as string[];

        expect(await rowOf(savedId!)).not.toHaveProperty("othersWroteAt");
    });

    it("marks a habit promoted from a marked activity", async () => {
        expect.assertions(1);

        const marked = await insertMemory({ memory: "Went running on Monday", othersWroteAt: 1, type: "activity" });
        const plain = await insertMemory({ memory: "Went running on Wednesday", type: "activity" });

        const { promotedIds } = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(applyReflectionOps, {
                    ops: [{ confidence: 90, importance: 80, kind: "promote", memory: "The user runs often", sourceIds: [marked, plain], type: "preference" }],
                    userId: USER,
                }),
        );

        expect(await rowOf(promotedIds[0])).toMatchObject({ othersWroteAt: expect.any(Number) });
    });

    it("marks a merge's survivor that absorbs a marked row, and an update's survivor that takes a marked row's words", async () => {
        expect.assertions(2);

        const mergeSurvivor = await insertMemory({ memory: "The user prefers tabs." });
        const mergeAbsorbed = await insertMemory({ memory: "The user prefers tabs", othersWroteAt: 1 });
        const updateSurvivor = await insertMemory({ memory: "The user lives in Hamburg" });
        const updateAbsorbed = await insertMemory({ memory: "The user lives in Berlin", othersWroteAt: 1 });

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(applyReflectionOps, {
                    ops: [
                        { kind: "patch", memory: "The user prefers tabs", memoryId: mergeSurvivor },
                        { byMemoryId: mergeSurvivor, kind: "supersede", memoryId: mergeAbsorbed, merge: true },
                        { kind: "patch", memory: "The user moved from Berlin to Hamburg", memoryId: updateSurvivor },
                        { byMemoryId: updateSurvivor, kind: "supersede", memoryId: updateAbsorbed, revised: true },
                    ],
                    userId: USER,
                }),
        );

        expect(await rowOf(mergeSurvivor)).toMatchObject({ othersWroteAt: expect.any(Number) });
        expect(await rowOf(updateSurvivor)).toMatchObject({ othersWroteAt: expect.any(Number) });
    });

    it("leaves unmarked a survivor that keeps its own text: a duplicate's or a contradiction's", async () => {
        expect.assertions(2);

        const kept = await insertMemory({ memory: "The user prefers tabs" });
        const duplicate = await insertMemory({ memory: "The user prefers tabs.", othersWroteAt: 1 });
        const newer = await insertMemory({ memory: "The user lives in Hamburg" });
        const contradicted = await insertMemory({ memory: "The user lives in Berlin", othersWroteAt: 1 });

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(applyReflectionOps, {
                    ops: [
                        { byMemoryId: kept, duplicate: true, kind: "supersede", memoryId: duplicate },
                        { byMemoryId: newer, kind: "supersede", memoryId: contradicted },
                    ],
                    userId: USER,
                }),
        );

        expect(await rowOf(kept)).not.toHaveProperty("othersWroteAt");
        expect(await rowOf(newer)).not.toHaveProperty("othersWroteAt");
    });

    it("keeps a row's own mark when reflection rewords it in place", async () => {
        expect.assertions(1);

        const memoryId = await insertMemory({ othersWroteAt: 1 });

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(applyReflectionOps, { ops: [{ kind: "patch", memory: "The user works as a nurse", memoryId }], userId: USER }),
        );

        expect(await rowOf(memoryId)).toMatchObject({ othersWroteAt: 1 });
    });
});
