/**
 * Nightly reflection retires a fact past its end date wherever it sits in the scope, and an expiry planned before a
 * restatement moved the end date leaves the fact in place. It retires a memory mentioned once and unconfirmed for 60
 * days the same way, and never a stated, confirmed, pinned or recently brought-back one.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { applyReflectionOps, runMemoryReflection } from "./reflection";
import { REFLECTION_LIMITS, retiresUnconfirmed, UNCONFIRMED_COUNTED_SINCE, UNCONFIRMED_RETIRE_AFTER_MS } from "./reflection-logic";

const { registry } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>() };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../chat/lib/model-filter-rules", () => {
    return {
        loadModelFilterRules: async () => {
            return {};
        },
    };
});
vi.mock("../lib/utility-model", () => {
    return {
        getUtilityModel: async () => {
            throw new Error("no model in this test");
        },
    };
});
vi.mock("../lib/services", () => {
    return { gatewayFetch: () => async () => new Response("{}") };
});

const USER = "user-a";
const DAY = 24 * 60 * 60 * 1000;
// 03:00 UTC on 2026-09-26: inside the 02:00-06:00 night window.
const NIGHT = Date.UTC(2026, 8, 26, 3, 0);

let harness: ReturnType<typeof lunoraTest>;

const insert = async (memory: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("memories", {
                lastConfirmedAt: Date.now(),
                memory,
                source: "auto",
                type: "identity",
                updatedAt: Date.now(),
                userId: USER,
                ...fields,
            }),
    );

const supersededBy = async (id: string): Promise<unknown> => {
    const row = await harness.run(async (ctx: any) => await ctx.db.get("memories", id));

    return row.supersededBy;
};

beforeAll(async () => {
    registerModule(registry, "memory_reflection", await import("./reflection"));
    registerModule(registry, "bots_functions", await import("../bots/functions"));
});

beforeEach(async () => {
    vi.useFakeTimers({ now: NIGHT - 30 * DAY, toFake: ["Date"] });
    harness = lunoraTest(schema as never);

    await harness.run(async (ctx: any) => {
        await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: USER });
        await ctx.db.insert("memoryReflectionState", { lastActiveAt: NIGHT - 60 * 60 * 1000, userId: USER });
    });
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("reflection and expired facts", () => {
    it("retires an old expired fact that the recency selection leaves out", async () => {
        const expired = await insert("User is in Lisbon until 2026-09-20", { validUntil: "2026-09-20" });

        vi.setSystemTime(NIGHT - 60 * 60 * 1000);

        for (let i = 0; i < REFLECTION_LIMITS.maxMemories; i += 1) {
            await insert(`Fact ${i.toString(36)} q${i * 7919} z${i * 104_729}`);
        }

        vi.setSystemTime(NIGHT);
        await harness.action(async (ctx: any) => await ctx.runAction(runMemoryReflection, { userId: USER }));

        expect(await supersededBy(expired)).toBe(expired);
    });

    it("keeps a fact whose end date moved after the expiry was planned", async () => {
        const renewed = await insert("User is in Lisbon until 2026-09-30", { validUntil: "2026-09-30" });
        const ended = await insert("User is in Porto until 2026-09-20", { validUntil: "2026-09-20" });
        const ops = [renewed, ended].map((memoryId) => {
            return { byMemoryId: memoryId, expiredOn: "2026-09-26", kind: "supersede" as const, memoryId };
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(applyReflectionOps, { ops, userId: USER }));

        expect(await supersededBy(renewed)).toBeUndefined();
        expect(await supersededBy(ended)).toBe(ended);
    });
});

describe("reflection and memories nobody confirmed", () => {
    // A night well past the day the 60 days start from, inside the night window.
    const LATER_NIGHT = Date.UTC(2027, 1, 26, 3, 0);
    const SINCE = UNCONFIRMED_COUNTED_SINCE;
    const stored = async (id: string) => await harness.run(async (ctx: any) => await ctx.db.get("memories", id));
    const once = { importedFrom: "chatgpt" as const, source: "imported", sourceKeys: ["import:chatgpt"] };

    it.each([
        ["mentioned once for 60 days", {}, true],
        ["mentioned once for a day less", { lastConfirmedAt: SINCE + DAY }, false],
        ["confirmed by a second source", { sourceKeys: ["import:chatgpt", "import:claude"] }, false],
        ["stated by the person", { evidence: { quote: "I ski" }, source: "auto" }, false],
        ["pinned", { pinned: true }, false],
        ["unpinned 10 days ago", { updatedAt: SINCE + 50 * DAY }, false],
        ["brought back 10 days ago", { restoredAt: SINCE + 50 * DAY }, false],
        ["saved before sources were counted, never confirmed since", { sourceKeys: undefined }, true],
        ["saved before sources were counted, confirmed after its save", { _creationTime: SINCE - 90 * DAY, sourceKeys: undefined }, false],
        ["a summary without counted sources", { source: "compressed", sourceKeys: undefined }, false],
    ])("decides for a row %s", (_label, fields, retired) => {
        // Saved on the day the 60 days start from, checked 60 days later.
        const row = { _creationTime: SINCE, _id: "r1", lastConfirmedAt: SINCE, ...once, ...fields };

        expect(retiresUnconfirmed(row, SINCE + UNCONFIRMED_RETIRE_AFTER_MS)).toBe(retired);
    });

    it("counts the 60 days of a row last confirmed long before the rule from the day it starts", () => {
        const row = { _creationTime: SINCE - 300 * DAY, _id: "r1", lastConfirmedAt: SINCE - 300 * DAY, ...once };

        expect(retiresUnconfirmed(row, SINCE + UNCONFIRMED_RETIRE_AFTER_MS - DAY)).toBe(false);
        expect(retiresUnconfirmed(row, SINCE + UNCONFIRMED_RETIRE_AFTER_MS)).toBe(true);
    });

    it("retires a one-off past 60 days with its reason, and keeps the stated, confirmed, pinned and newer ones", async () => {
        vi.setSystemTime(LATER_NIGHT - 61 * DAY);

        const oneOff = await insert("User owns a red kayak", once);
        const confirmed = await insert("Partner works night shifts at the harbour", { ...once, sourceKeys: ["import:chatgpt", "import:claude"] });
        const stated = await insert("Speaks Portuguese with the grandparents", { evidence: { quote: "we speak Portuguese at home" } });
        const pinned = await insert("Allergic to cat hair since childhood", { ...once, pinned: true });

        vi.setSystemTime(LATER_NIGHT - 30 * DAY);

        const newer = await insert("Collects vintage fountain pens", once);

        vi.setSystemTime(LATER_NIGHT);
        await harness.run(async (ctx: any) => {
            const state = await ctx.db
                .query("memoryReflectionState")
                .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                .unique();

            await ctx.db.patch("memoryReflectionState", state._id, { lastActiveAt: LATER_NIGHT - 60 * 60 * 1000 });
        });
        await harness.action(async (ctx: any) => await ctx.runAction(runMemoryReflection, { userId: USER }));

        expect(await stored(oneOff)).toMatchObject({ retiredAt: LATER_NIGHT, retiredReason: "unconfirmed", supersededBy: oneOff });

        for (const id of [confirmed, stated, pinned, newer]) {
            expect(await supersededBy(id)).toBeUndefined();
        }
    });

    it("leaves a stale activity to decay rather than retire it twice", async () => {
        vi.setSystemTime(LATER_NIGHT - 61 * DAY);

        const activity = await insert("Went to a pottery class", { ...once, confidence: 70, type: "activity" });

        vi.setSystemTime(LATER_NIGHT);
        await harness.run(async (ctx: any) => {
            const state = await ctx.db
                .query("memoryReflectionState")
                .withIndex("by_userId", (q: any) => q.eq("userId", USER))
                .unique();

            await ctx.db.patch("memoryReflectionState", state._id, { lastActiveAt: LATER_NIGHT - 60 * 60 * 1000 });
        });
        await harness.action(async (ctx: any) => await ctx.runAction(runMemoryReflection, { userId: USER }));

        expect(await stored(activity)).toMatchObject({ confidence: 55 });
        expect(await supersededBy(activity)).toBeUndefined();
    });

    it("keeps a row confirmed after its retirement was planned", async () => {
        vi.setSystemTime(LATER_NIGHT - 61 * DAY);

        const id = await insert("User owns a red kayak", { ...once, sourceKeys: ["import:chatgpt", "import:claude"] });

        vi.setSystemTime(LATER_NIGHT);
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(applyReflectionOps, { ops: [{ byMemoryId: id, kind: "supersede", memoryId: id, unconfirmed: true }], userId: USER }),
        );

        expect(await supersededBy(id)).toBeUndefined();
    });
});
