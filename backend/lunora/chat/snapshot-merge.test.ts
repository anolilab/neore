/**
 * A guest's snapshot links when the guest merges into an account (`lib/snapshot-merge.ts#mergeSnapshotLinksPage`): the account ends at or
 * under 50 live links as chat owner and as maker, the newest links are the ones kept, the rest are revoked whole, and a call repeated or
 * cut off anywhere decides the same again. The same step inside the merge's `reassignGlobalRows` (its query budget) is in
 * `lib/account-merge.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { mergeSnapshotLinksPage } from "./lib/snapshot-merge";
import { claimMakerSlot } from "./lib/snapshot-slots";

const NOW = Date.UTC(2026, 0, 15, 12);
const DAY = 24 * 60 * 60 * 1000;
const CAP = 50;
/** Statements one call may spend: room for a few links a call, as the merge's loop leaves it. */
const BUDGET = 40;
const THREAD = "thread-0";

let harness: ReturnType<typeof lunoraTest>;
let serial = 0;

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    serial = 0;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

interface Seed {
    /** Newer links have a later `createdAt`. */
    age?: number;
    expiresAt?: number;
    maker?: string;
    owner?: string;
    /** The place the link holds (`slot` of the maker's range), under `slotOwner` (the maker unless said). None: a link made before places. */
    slot?: number;
    slotOwner?: string;
}

/** One live link with its body and, when it has one, its place; `age` 0 is the newest. */
const seed = async ({ age = 0, expiresAt = NOW + 7 * DAY, maker = "guest", owner = "guest", slot, slotOwner = maker }: Seed = {}) => {
    serial += 1;

    return (await harness.run(async (context: any) => {
        const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: maker, expiresAt, messages: [], ownerId: owner });
        const slotId =
            slot === undefined ? undefined : await context.db.insert("chatSnapshotSlots", { claimedAt: NOW - DAY, createdBy: slotOwner, expiresAt, slot });
        const id = await context.db.insert("chatSnapshots", {
            audience: "anyone",
            bodyId,
            createdAt: NOW - DAY - age * 1000,
            createdBy: maker,
            expiresAt,
            includesToolDetails: false,
            messageCount: 0,
            ownerId: owner,
            threadId: THREAD,
            tokenHash: `hash-${String(serial)}`,
            ...(slotId !== undefined && { slotId }),
        });

        return { bodyId, id, slotId };
    })) as { bodyId: string; id: string; slotId?: string };
};

/** The account's own links, each with a place, as creates leave them: slots 0 … count - 1. */
const seedAccount = async (count: number, account = "user", firstAge = 1000) => {
    for (let index = 0; index < count; index += 1) {
        await seed({ age: firstAge + index, maker: account, owner: account, slot: index });
    }
};

const call = async (budget = BUDGET, from = "guest", to = "user") =>
    (await harness.run(async (context: any) => await mergeSnapshotLinksPage(context, from, to, budget))) as Awaited<ReturnType<typeof mergeSnapshotLinksPage>>;

/** Calls until a call finds nothing left; every call's result is kept. */
const mergeUntilDone = async (budget = BUDGET) => {
    const calls: Awaited<ReturnType<typeof call>>[] = [];

    for (let round = 0; round < 80; round += 1) {
        const result = await call(budget);

        calls.push(result);

        if (result.done) {
            return calls;
        }
    }

    throw new Error("the merge did not finish");
};

const tables = async () =>
    (await harness.run(async (context: any) => {
        const { page: links } = (await context.db.chatSnapshots.findMany({})) as { page: any[] };
        const { page: bodies } = (await context.db.chatSnapshotBodies.findMany({})) as { page: any[] };
        const { page: slots } = (await context.db.chatSnapshotSlots.findMany({})) as { page: any[] };

        return { bodies, links, slots };
    })) as { bodies: any[]; links: any[]; slots: any[] };

const liveOf = (links: any[], column: "createdBy" | "ownerId", account: string) => links.filter((link) => link[column] === account && link.expiresAt > NOW);

/** What must hold of every account whatever happened: no more live links than the caps, one place a link, no place twice. */
const expectWhole = async (account = "user") => {
    const { bodies, links, slots } = await tables();
    const slotIds = new Set(slots.map((slot) => slot._id));

    expect(liveOf(links, "ownerId", account).length).toBeLessThanOrEqual(CAP);
    expect(liveOf(links, "createdBy", account).length).toBeLessThanOrEqual(CAP);

    const places = slots.filter((slot) => slot.createdBy === account).map((slot) => slot.slot);

    expect(new Set(places).size).toBe(places.length);
    expect(Math.max(-1, ...places)).toBeLessThan(CAP);

    for (const link of links) {
        // Every link has its body, and a link made by the account holds a place of the account's own.
        expect(bodies.some((body) => body._id === link.bodyId)).toBe(true);

        if (link.slotId !== undefined && link.createdBy === account) {
            expect(slotIds.has(link.slotId)).toBe(true);
        }
    }
};

/** A `ctx.db` whose next write to `table` throws first, as a `.global()` statement that fails part-way through a step does. */
const failingNextWriteTo = (db: any, table: string, method: "insert" | "patch") => {
    let failed = false;

    return new Proxy(db, {
        get: (target, key) => {
            const value = target[key];

            if (key === method && typeof value === "function") {
                return async (name: string, ...rest: unknown[]) => {
                    if (name === table && !failed) {
                        failed = true;

                        throw new Error("D1 statement failed");
                    }

                    return await value.call(target, name, ...rest);
                };
            }

            return typeof value === "function" ? value.bind(target) : value;
        },
    });
};

describe("a guest's snapshot links merging into an account", () => {
    it("moves every link, with its body and its place, when the account has room", async () => {
        await seedAccount(5);
        await seed({ age: 0, slot: 0 });
        await seed({ age: 1, slot: 1 });
        await seed({ age: 2, slot: 2 });

        const calls = await mergeUntilDone();
        const { bodies, links, slots } = await tables();
        const mine = links.filter((link) => link.ownerId === "user");

        expect(calls.reduce((sum, result) => sum + result.revoked, 0)).toBe(0);
        expect(mine).toHaveLength(8);
        expect(links.every((link) => link.ownerId === "user" && link.createdBy === "user")).toBe(true);
        expect(bodies.every((body) => body.ownerId === "user" && body.createdBy === "user")).toBe(true);
        // The guest's three places followed their links: the account holds eight, each in its own place.
        expect(
            slots
                .filter((slot) => slot.createdBy === "user")
                .map((slot) => slot.slot)
                .toSorted((a, b) => a - b),
        ).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(slots.some((slot) => slot.createdBy === "guest")).toBe(false);
        await expectWhole();
    });

    it("keeps all of them when they bring the account to exactly the cap", async () => {
        await seedAccount(CAP - 3);

        for (let age = 0; age < 3; age += 1) {
            await seed({ age, slot: age });
        }

        const calls = await mergeUntilDone();
        const { links } = await tables();

        expect(calls.reduce((sum, result) => sum + result.revoked, 0)).toBe(0);
        expect(liveOf(links, "ownerId", "user")).toHaveLength(CAP);
        expect(liveOf(links, "createdBy", "user")).toHaveLength(CAP);
        await expectWhole();
    });

    it("keeps the newest links up to the cap and revokes the oldest whole: body, place and link", async () => {
        await seedAccount(CAP - 5);

        const guest = [] as { bodyId: string; id: string; slotId?: string }[];

        for (let age = 0; age < 12; age += 1) {
            guest.push(await seed({ age, slot: age }));
        }

        const calls = await mergeUntilDone();
        const { bodies, links, slots } = await tables();
        const names = (id: string) => links.find((link) => link._id === id);

        expect(calls.reduce((sum, result) => sum + result.moved, 0)).toBe(5);
        expect(calls.reduce((sum, result) => sum + result.revoked, 0)).toBe(7);
        // Ages 0 to 4 are the newest five: theirs. The other seven are gone, with their bodies and their places.
        expect(guest.slice(0, 5).every((row) => names(row.id)?.ownerId === "user" && names(row.id)?.createdBy === "user")).toBe(true);

        for (const row of guest.slice(5)) {
            expect(names(row.id)).toBeUndefined();
            expect(bodies.some((body) => body._id === row.bodyId)).toBe(false);
            expect(slots.some((slot) => slot._id === row.slotId)).toBe(false);
        }

        expect(liveOf(links, "ownerId", "user")).toHaveLength(CAP);
        expect(liveOf(links, "createdBy", "user")).toHaveLength(CAP);
        expect(links.some((link) => link.ownerId === "guest" || link.createdBy === "guest")).toBe(false);
        await expectWhole();
    });

    it("revokes every link of a guest whose account is already at the cap", async () => {
        await seedAccount(CAP);
        await seed({ age: 0, slot: 0 });
        await seed({ age: 1, slot: 1 });

        const calls = await mergeUntilDone();
        const { links, slots } = await tables();

        expect(calls.reduce((sum, result) => sum + result.revoked, 0)).toBe(2);
        expect(links).toHaveLength(CAP);
        expect(slots.some((slot) => slot.createdBy === "guest")).toBe(false);
        await expectWhole();
    });

    it("does nothing when called again after the merge, and when there was nothing to merge", async () => {
        await seed({ age: 0, slot: 0 });
        await mergeUntilDone();

        const before = await tables();
        const again = await call();

        expect(again).toMatchObject({ done: true, moved: 0, revoked: 0, statements: 1 });
        expect(await tables()).toEqual(before);
        expect(await call(BUDGET, "nobody", "user")).toMatchObject({ done: true, moved: 0, revoked: 0 });
    });

    it("counts only live links against the caps: links that expired do not, and the guest's expired ones move as they are", async () => {
        await seedAccount(CAP - 5);

        // Twenty links of the account that lapsed still await the sweep: no room taken.
        for (let age = 0; age < 20; age += 1) {
            await seed({ age: 5000 + age, expiresAt: NOW - 1000, maker: "user", owner: "user" });
        }

        for (let age = 0; age < 5; age += 1) {
            await seed({ age, slot: age });
        }

        // Expired links of the guest are no one's room either: moved, and never revoked, whatever the account holds.
        const lapsed = await seed({ age: 9000, expiresAt: NOW - 1000, slot: 30 });

        const calls = await mergeUntilDone();
        const { links } = await tables();

        expect(calls.reduce((sum, result) => sum + result.revoked, 0)).toBe(0);
        expect(liveOf(links, "ownerId", "user")).toHaveLength(CAP);
        expect(links.find((link) => link._id === lapsed.id)).toMatchObject({ createdBy: "user", ownerId: "user" });
        await expectWhole();
    });

    it("takes room under each cap a link takes: owner only, maker only, or both", async () => {
        // The account is at the owner cap through chats of its own made by others, and has room as a maker.
        for (let index = 0; index < CAP; index += 1) {
            await seed({ age: 100 + index, maker: "grantee", owner: "user", slot: index });
        }

        const bothNewest = await seed({ age: 0, slot: 0 });
        const makerOnly = await seed({ age: 1, owner: "elsewhere", slot: 1 });
        const ownerOnly = await seed({ age: 2, maker: "grantee-2", owner: "guest", slot: 0 });

        await mergeUntilDone();

        const { links, slots } = await tables();
        const byId = (id: string) => links.find((link) => link._id === id);

        // Owner cap full: the link that needs it (both, owner only) is revoked, the maker-only link still moves with its place.
        expect(byId(bothNewest.id)).toBeUndefined();
        expect(byId(ownerOnly.id)).toBeUndefined();
        expect(byId(makerOnly.id)).toMatchObject({ createdBy: "user", ownerId: "elsewhere" });
        expect(slots.find((slot) => slot._id === makerOnly.slotId)).toMatchObject({ createdBy: "user" });
        expect(liveOf(links, "ownerId", "user")).toHaveLength(CAP);
        await expectWhole();
    });

    it("revokes a link whose maker has no place left while the chat owner has room, keeping the newer one", async () => {
        // The account made 49 links on other people's chats: one place left as a maker, every place as an owner.
        for (let index = 0; index < CAP - 1; index += 1) {
            await seed({ age: 100 + index, maker: "user", owner: `owner-${String(index)}`, slot: index });
        }

        const newest = await seed({ age: 0, slot: 0 });
        const older = await seed({ age: 1, slot: 1 });

        await mergeUntilDone();

        const { bodies, links, slots } = await tables();

        expect(links.find((link) => link._id === newest.id)).toMatchObject({ createdBy: "user", ownerId: "user" });
        expect(slots.find((slot) => slot._id === newest.slotId)).toMatchObject({ createdBy: "user", slot: CAP - 1 });
        expect(links.some((link) => link._id === older.id)).toBe(false);
        expect(bodies.some((body) => body._id === older.bodyId)).toBe(false);
        expect(slots.some((slot) => slot._id === older.slotId)).toBe(false);
        expect(liveOf(links, "createdBy", "user")).toHaveLength(CAP);
        await expectWhole();
    });

    it("moves an owner-only link without touching the place of the grantee who made it", async () => {
        const link = await seed({ age: 0, maker: "grantee", owner: "guest", slot: 3, slotOwner: "grantee" });

        await mergeUntilDone();

        const { links, slots } = await tables();

        expect(links.find((row) => row._id === link.id)).toMatchObject({ createdBy: "grantee", ownerId: "user", slotId: link.slotId });
        expect(slots.find((slot) => slot._id === link.slotId)).toMatchObject({ createdBy: "grantee", slot: 3 });
    });

    it("gives a link made before places existed a place of the account's own", async () => {
        const legacy = await seed({ age: 0 });

        await mergeUntilDone();

        const { links, slots } = await tables();
        const moved = links.find((row) => row._id === legacy.id);

        expect(moved).toMatchObject({ createdBy: "user", ownerId: "user" });
        expect(moved.slotId).toBeDefined();
        expect(slots.find((slot) => slot._id === moved.slotId)).toMatchObject({ createdBy: "user", slot: 0 });
        await expectWhole();
    });

    it("moves a link into a free place of the account's range, never one it holds", async () => {
        // The account holds places 0 and 2: the guest's link, made under place 0, takes 1.
        await seed({ age: 1000, maker: "user", owner: "user", slot: 0 });
        await seed({ age: 1001, maker: "user", owner: "user", slot: 2 });

        const mine = await seed({ age: 0, slot: 0 });

        await mergeUntilDone();

        const { slots } = await tables();

        expect(slots.find((slot) => slot._id === mine.slotId)).toMatchObject({ createdBy: "user", slot: 1 });
        await expectWhole();
    });

    it("spends no more than the call's statement budget, a few links a call, and resumes where the last call stopped", async () => {
        await seedAccount(CAP - 4);

        for (let age = 0; age < 9; age += 1) {
            await seed({ age, slot: age });
        }

        const calls = await mergeUntilDone();

        expect(calls.length).toBeGreaterThan(1);
        expect(Math.max(...calls.map((result) => result.statements))).toBeLessThanOrEqual(BUDGET);
        await expectWhole();
    });

    describe("a call cut off at any statement", () => {
        const surviveCutOff = async (table: string, method: "insert" | "patch") => {
            await seedAccount(CAP - 2);
            await seed({ age: 0, slot: 0 });
            await seed({ age: 1, slot: 1 });
            await seed({ age: 2, slot: 2 });
            await seed({ age: 3, slot: 3 });

            await expect(
                harness.run(
                    async (context: any) =>
                        await mergeSnapshotLinksPage({ ...context, db: failingNextWriteTo(context.db, table, method) }, "guest", "user", BUDGET),
                ),
            ).rejects.toThrow("D1 statement failed");

            // The statements before the failed one stay (the three writes of a link are not one transaction): the next calls finish it.
            await expectWhole();
            await mergeUntilDone();
            await expectWhole();

            const { links } = await tables();

            // Two of the four fit, the newest two; the account is at the cap and the guest has nothing left.
            expect(liveOf(links, "ownerId", "user")).toHaveLength(CAP);
            expect(links.some((link) => link.ownerId === "guest" || link.createdBy === "guest")).toBe(false);

            return links.filter((link) => link.ownerId === "user").map((link) => link.tokenHash);
        };

        // The seeded guest links are `hash-49` (the newest) to `hash-52` (the oldest): the newest is kept whatever the cut-off.
        it("after its place moved and before its link did", async () => {
            expect(await surviveCutOff("chatSnapshots", "patch")).toContain(`hash-${String(CAP - 1)}`);
        });

        it("after its link moved and before its body did", async () => {
            expect(await surviveCutOff("chatSnapshotBodies", "patch")).toContain(`hash-${String(CAP - 1)}`);
        });

        it("before its place moved", async () => {
            expect(await surviveCutOff("chatSnapshotSlots", "patch")).toContain(`hash-${String(CAP - 1)}`);
        });

        it("when it was revoking", async () => {
            await seedAccount(CAP);
            await seed({ age: 0, slot: 0 });

            await expect(
                harness.run(async (context: any) => {
                    const db = new Proxy(context.db, {
                        get: (target, key) => {
                            const value = target[key];

                            if (key === "delete" && typeof value === "function") {
                                return async (name: string, ...rest: unknown[]) => {
                                    if (name === "chatSnapshots") {
                                        throw new Error("D1 statement failed");
                                    }

                                    return await value.call(target, name, ...rest);
                                };
                            }

                            return typeof value === "function" ? value.bind(target) : value;
                        },
                    });

                    return await mergeSnapshotLinksPage({ ...context, db }, "guest", "user", BUDGET);
                }),
            ).rejects.toThrow("D1 statement failed");

            await mergeUntilDone();

            const { links } = await tables();

            expect(links).toHaveLength(CAP);
            await expectWhole();
        });
    });

    describe("while the account makes links of its own", () => {
        it("answers busy, moving nothing, when a create takes the place the link was to have, and settles on the next call", async () => {
            await seed({ age: 0, slot: 5 });

            const outcome = (await harness.run(async (context: any) => {
                const raced = new Proxy(context.db, {
                    get: (target, key) => {
                        const value = target[key];

                        if (key === "patch" && typeof value === "function") {
                            return async (name: string, id: string, fields: Record<string, unknown>) => {
                                if (name === "chatSnapshotSlots" && fields.createdBy === "user") {
                                    // Another shard's create takes the very place, just before the move writes it.
                                    await target.insert("chatSnapshotSlots", { claimedAt: NOW, createdBy: "user", expiresAt: NOW + DAY, slot: fields.slot });
                                }

                                return await value.call(target, name, id, fields);
                            };
                        }

                        return typeof value === "function" ? value.bind(target) : value;
                    },
                });

                return await mergeSnapshotLinksPage({ ...context, db: raced }, "guest", "user", BUDGET);
            })) as Awaited<ReturnType<typeof call>>;

            expect(outcome).toMatchObject({ busy: true, done: false, moved: 0 });
            const before = await tables();

            expect(before.links[0]).toMatchObject({ createdBy: "guest", ownerId: "guest" });

            await mergeUntilDone();

            const { links, slots } = await tables();

            expect(links[0]).toMatchObject({ createdBy: "user", ownerId: "user" });
            // The create kept place 0, and the link took the next free one.
            expect(
                slots
                    .filter((slot) => slot.createdBy === "user")
                    .map((slot) => slot.slot)
                    .toSorted((a, b) => a - b),
            ).toEqual([0, 1]);
            await expectWhole();
        });

        it("leaves the account at the cap when creates fill the room between two calls: the older links are revoked", async () => {
            await seedAccount(CAP - 2);

            const kept = [await seed({ age: 0, slot: 0 }), await seed({ age: 1, slot: 1 }), await seed({ age: 2, slot: 2 })];

            // A call with room for one link moves the newest; a create of the account then takes the last place; the rest find no room.
            const first = await call(1 + 1 + 13);

            expect(first).toMatchObject({ done: false, moved: 1 });

            await harness.run(async (context: any) => {
                const claim = await claimMakerSlot(context, "user", NOW + DAY, () => undefined);

                expect(claim.kind).toBe("claimed");

                const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: "user", expiresAt: NOW + DAY, messages: [], ownerId: "user" });

                await context.db.insert("chatSnapshots", {
                    audience: "anyone",
                    bodyId,
                    createdAt: NOW,
                    createdBy: "user",
                    expiresAt: NOW + DAY,
                    includesToolDetails: false,
                    messageCount: 0,
                    ownerId: "user",
                    slotId: (claim as { id: string }).id,
                    threadId: THREAD,
                    tokenHash: "hash-create",
                });
            });

            const calls = await mergeUntilDone();
            const { links } = await tables();

            expect(calls.reduce((sum, result) => sum + result.revoked, 0)).toBe(2);
            expect(links.find((link) => link._id === kept[0]!.id)).toMatchObject({ ownerId: "user" });
            expect(links.some((link) => link.tokenHash === "hash-create")).toBe(true);
            expect(liveOf(links, "ownerId", "user")).toHaveLength(CAP);
            expect(liveOf(links, "createdBy", "user")).toHaveLength(CAP);
            await expectWhole();
        });
    });
});
