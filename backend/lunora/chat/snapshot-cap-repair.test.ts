/**
 * The cap repair (`lib/snapshot-cap-repair.ts`, run as `repairSnapshotMakerCaps` from the daily orphan sweep): a maker a rollout left above
 * 50 live links, through a placeless link a build from before places inserted, is brought back to 50. Only settled links (older than the
 * create's deadline plus margin) are looked at, the newest are kept, and a placeless link left gets a free place.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { repairOverCapMakersPage, SNAPSHOT_REPAIR_BUDGET, SNAPSHOT_REPAIR_PAGE } from "./lib/snapshot-cap-repair";
import { SNAPSHOT_ORPHAN_GRACE_MS } from "./lib/snapshot-slots";
import { repairSnapshotMakerCaps, sweepOrphanSnapshotSlots } from "./snapshots";

const NOW = Date.UTC(2026, 0, 15, 12);
const DAY = 24 * 60 * 60 * 1000;
const CAP = 50;
/** Older than a create's deadline plus the margin: a link nothing is still about to recount. */
const SETTLED = SNAPSHOT_ORPHAN_GRACE_MS + 1000;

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
    /** How long before now the link was made: a larger number is an older link. */
    ago: number;
    /** The body is never written (a link whose create died after its link, or a body already reclaimed). */
    bodiless?: boolean;
    expiresAt?: number;
    maker: string;
    /** The place the link holds. None: a link a build from before places made. */
    slot?: number;
}

/** One link with its body and, when it has one, its place; the token hash names it in assertions. */
const seed = async ({ ago, bodiless = false, expiresAt = NOW + 7 * DAY, maker, slot }: Seed): Promise<string> => {
    serial += 1;

    const hash = `hash-${String(serial)}`;

    await harness.run(async (context: any) => {
        const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: maker, expiresAt, messages: [], ownerId: maker });
        const slotId =
            slot === undefined ? undefined : await context.db.insert("chatSnapshotSlots", { claimedAt: NOW - ago, createdBy: maker, expiresAt, slot });

        await context.db.insert("chatSnapshots", {
            audience: "anyone",
            bodyId,
            createdAt: NOW - ago,
            createdBy: maker,
            expiresAt,
            includesToolDetails: false,
            messageCount: 0,
            ownerId: maker,
            threadId: "thread-0",
            tokenHash: hash,
            ...(slotId !== undefined && { slotId }),
        });

        if (bodiless) {
            await context.db.delete("chatSnapshotBodies", bodyId);
        }
    });

    return hash;
};

/** A maker's links as creates leave them: `count` placed links, slots 0 … count - 1, the first the newest. */
const seedPlaced = async (maker: string, count: number): Promise<string[]> => {
    const hashes: string[] = [];

    for (let index = 0; index < count; index += 1) {
        hashes.push(await seed({ ago: SETTLED + 10_000 + index * 1000, maker, slot: index }));
    }

    return hashes;
};

const tables = async () =>
    (await harness.run(async (context: any) => {
        const { page: links } = (await context.db.chatSnapshots.findMany({})) as { page: any[] };
        const { page: bodies } = (await context.db.chatSnapshotBodies.findMany({})) as { page: any[] };
        const { page: slots } = (await context.db.chatSnapshotSlots.findMany({})) as { page: any[] };

        return { bodies, links, slots };
    })) as { bodies: any[]; links: any[]; slots: any[] };

const hashesOf = async (maker: string): Promise<string[]> => {
    const { links } = await tables();

    return links.filter((link) => link.createdBy === maker).map((link) => link.tokenHash);
};

const byText = (first: string, second: string): number => first.localeCompare(second);
const sorted = (list: string[]): string[] => list.toSorted(byText);

const page = async (cursor: string | null = null, left = SNAPSHOT_REPAIR_BUDGET) =>
    (await harness.run(async (context: any) => await repairOverCapMakersPage(context, cursor, { left }))) as Awaited<
        ReturnType<typeof repairOverCapMakersPage>
    >;

/** Pages until none is owed; every page's result is kept. */
const repairUntilDone = async (left = SNAPSHOT_REPAIR_BUDGET) => {
    const pages: Awaited<ReturnType<typeof page>>[] = [];
    let cursor: string | null = null;

    for (let round = 0; round < 60; round += 1) {
        const result = await page(cursor, left);

        pages.push(result);

        if (!result.more) {
            return pages;
        }

        cursor = result.cursor;
    }

    throw new Error("the repair did not finish");
};

const total = (pages: Awaited<ReturnType<typeof page>>[], key: "placed" | "revoked") => pages.reduce((sum, result) => sum + result[key], 0);

/** What must hold of every maker afterwards: at most the cap, each link its body, and no place used twice. */
const expectWhole = async () => {
    const { bodies, links, slots } = await tables();
    const slotIds = new Set(slots.map((slot) => slot._id));
    const makers = new Set(links.map((link) => link.createdBy));

    for (const maker of makers) {
        expect(links.filter((link) => link.createdBy === maker && link.expiresAt > NOW).length).toBeLessThanOrEqual(CAP);

        const places = slots.filter((slot) => slot.createdBy === maker).map((slot) => slot.slot);

        expect(new Set(places).size).toBe(places.length);
        expect(Math.max(-1, ...places)).toBeLessThan(CAP);
    }

    for (const link of links) {
        if (link.slotId !== undefined) {
            expect(slotIds.has(link.slotId)).toBe(true);
        }

        expect(bodies.some((body) => body._id === link.bodyId)).toBe(true);
    }
};

describe("a maker a rollout left above the cap", () => {
    it("revokes the placeless link when it is the oldest: 51 live links end at 50, every place kept", async () => {
        const placed = await seedPlaced("maker", CAP);
        const placeless = await seed({ ago: SETTLED + 500_000, maker: "maker" });

        const pages = await repairUntilDone();
        const { links, slots } = await tables();

        expect(total(pages, "revoked")).toBe(1);
        expect(links.filter((link) => link.createdBy === "maker")).toHaveLength(CAP);
        expect(await hashesOf("maker")).not.toContain(placeless);
        expect(await hashesOf("maker")).toEqual(expect.arrayContaining(placed));
        expect(slots).toHaveLength(CAP);
        await expectWhole();
    });

    it("revokes the oldest link, not the placeless one, when a placed link is older: its place goes to the link that stays", async () => {
        const placed = await seedPlaced("maker", CAP);
        // The oldest placed link is the last of the list; the placeless one is newer than it.
        const placeless = await seed({ ago: SETTLED + 20_000, maker: "maker" });
        const oldest = placed.at(-1)!;

        const pages = await repairUntilDone();
        const { links, slots } = await tables();
        const kept = links.find((link) => link.tokenHash === placeless);

        expect(total(pages, "revoked")).toBe(1);
        expect(total(pages, "placed")).toBe(1);
        expect(await hashesOf("maker")).not.toContain(oldest);
        expect(await hashesOf("maker")).toContain(placeless);
        // The revoked link's place was freed and the kept link took it: still 50 places, the kept link holds one of the maker's own.
        expect(slots).toHaveLength(CAP);
        expect(kept?.slotId).toBeDefined();
        expect(slots.find((slot) => slot._id === kept.slotId)).toMatchObject({ createdBy: "maker", slot: CAP - 1 });
        await expectWhole();
    });

    it("keeps the newest and takes the oldest as many as are above the cap", async () => {
        const placed = await seedPlaced("maker", CAP);
        const oldPlaceless = [await seed({ ago: SETTLED + 900_000, maker: "maker" }), await seed({ ago: SETTLED + 800_000, maker: "maker" })];

        const pages = await repairUntilDone();

        expect(total(pages, "revoked")).toBe(2);
        expect(sorted(await hashesOf("maker"))).toEqual(sorted(placed));
        expect(await hashesOf("maker")).not.toEqual(expect.arrayContaining(oldPlaceless));
    });

    it("gives a placeless link the free place at 49 placed and 1 placeless, and revokes nothing", async () => {
        const placed = await seedPlaced("maker", CAP - 1);
        const placeless = await seed({ ago: SETTLED + 5000, maker: "maker" });

        const pages = await repairUntilDone();
        const { links, slots } = await tables();
        const link = links.find((row) => row.tokenHash === placeless);

        expect(total(pages, "revoked")).toBe(0);
        expect(total(pages, "placed")).toBe(1);
        expect(links).toHaveLength(CAP);
        expect(await hashesOf("maker")).toEqual(expect.arrayContaining([...placed, placeless]));
        expect(slots).toHaveLength(CAP);
        expect(slots.find((slot) => slot._id === link.slotId)).toMatchObject({ createdBy: "maker", expiresAt: link.expiresAt, slot: CAP - 1 });
        await expectWhole();
    });

    it("leaves a placeless link younger than the create's deadline and margin alone, beside a maker it does repair", async () => {
        // The control: another maker at 51 is trimmed in the same run, so a repair that did nothing would fail this test.
        await seedPlaced("control", CAP);
        await seed({ ago: SETTLED + 500_000, maker: "control" });
        await seedPlaced("young", CAP);
        const youngLinks = new Set([await seed({ ago: 1000, maker: "young" }), await seed({ ago: SNAPSHOT_ORPHAN_GRACE_MS - 1000, maker: "young" })]);

        const pages = await repairUntilDone();

        expect(total(pages, "revoked")).toBe(1);
        expect(await hashesOf("control")).toHaveLength(CAP);
        // 50 settled links and two that a create may still be recounting: nothing of this maker is touched, the two still hold none.
        const { links } = await tables();

        expect(links.filter((link) => link.createdBy === "young")).toHaveLength(CAP + 2);
        expect(links.filter((link) => youngLinks.has(link.tokenHash)).every((link) => link.slotId === undefined)).toBe(true);
    });

    it("decides from settled links only: 50 settled links and one still being created never cost an old link", async () => {
        await seedPlaced("control", CAP);
        await seed({ ago: SETTLED + 500_000, maker: "control" });
        const placed = await seedPlaced("maker", CAP);

        // An older placeless link that has settled would make the count 51; this one is young, it makes it 50 settled plus one in flight.
        await seed({ ago: 5000, maker: "maker" });

        const pages = await repairUntilDone();

        expect(total(pages, "revoked")).toBe(1);
        expect(await hashesOf("maker")).toEqual(expect.arrayContaining(placed));
    });

    it("leaves a maker at exactly 50 alone, beside one above it that is trimmed", async () => {
        await seedPlaced("control", CAP);
        await seed({ ago: SETTLED + 500_000, maker: "control" });
        const exact = await seedPlaced("exact", CAP);

        const before = await tables();
        const pages = await repairUntilDone();
        const { links } = await tables();

        expect(total(pages, "revoked")).toBe(1);
        expect(await hashesOf("control")).toHaveLength(CAP);
        expect(sorted(await hashesOf("exact"))).toEqual(sorted(exact));
        // Every link of the maker at 50 is the row it was.
        expect(sorted(links.filter((link) => link.createdBy === "exact").map((link) => link._id))).toEqual(
            sorted(before.links.filter((link) => link.createdBy === "exact").map((link) => link._id)),
        );
    });

    it("does not give places to a maker below the cap", async () => {
        await seedPlaced("control", CAP);
        await seed({ ago: SETTLED + 500_000, maker: "control" });
        const below = await seed({ ago: SETTLED + 5000, maker: "below" });

        const pages = await repairUntilDone();
        const { links } = await tables();

        expect(total(pages, "revoked")).toBe(1);
        expect(links.find((link) => link.tokenHash === below)?.slotId).toBeUndefined();
    });

    it("repairs two makers above the cap in one run", async () => {
        await seedPlaced("first", CAP);
        await seedPlaced("second", CAP);
        const gone = new Set([await seed({ ago: SETTLED + 500_000, maker: "first" }), await seed({ ago: SETTLED + 600_000, maker: "second" })]);

        const pages = await repairUntilDone();

        expect(total(pages, "revoked")).toBe(2);
        expect(await hashesOf("first")).toHaveLength(CAP);
        expect(await hashesOf("second")).toHaveLength(CAP);
        expect([...(await hashesOf("first")), ...(await hashesOf("second"))].some((hash) => gone.has(hash))).toBe(false);
        await expectWhole();
    });

    it("ignores an expired placeless link: the expiry sweep owns it", async () => {
        await seedPlaced("control", CAP);
        await seed({ ago: SETTLED + 500_000, maker: "control" });
        await seedPlaced("maker", CAP);

        const expired = await seed({ ago: SETTLED + 500_000, expiresAt: NOW - 1000, maker: "maker" });

        const pages = await repairUntilDone();

        expect(total(pages, "revoked")).toBe(1);
        expect(await hashesOf("maker")).toContain(expired);
    });

    it("revokes a link whose body is missing without failing, and leaves no place or row of it", async () => {
        const placed = await seedPlaced("maker", CAP);
        const bodiless = await seed({ ago: SETTLED + 500_000, bodiless: true, maker: "maker" });

        const pages = await repairUntilDone();
        const { links, slots } = await tables();

        expect(total(pages, "revoked")).toBe(1);
        expect(links.some((link) => link.tokenHash === bodiless)).toBe(false);
        expect(sorted(await hashesOf("maker"))).toEqual(sorted(placed));
        expect(slots).toHaveLength(CAP);
    });

    it("removes a link's body, its place, then the link last", async () => {
        const placed = await seedPlaced("maker", CAP);
        // The oldest is a placed link, so its three rows are all there to be removed.
        const placeless = await seed({ ago: SETTLED + 20_000, maker: "maker" });
        const removed: string[] = [];

        await harness.run(async (context: any) => {
            const db = new Proxy(context.db, {
                get: (target, key) => {
                    const value = target[key];

                    if (key === "delete" && typeof value === "function") {
                        return async (name: string, ...rest: unknown[]) => {
                            removed.push(name);

                            return await value.call(target, name, ...rest);
                        };
                    }

                    return typeof value === "function" ? value.bind(target) : value;
                },
            });

            await repairOverCapMakersPage({ ...context, db }, null, { left: SNAPSHOT_REPAIR_BUDGET });
        });

        expect(removed).toEqual(["chatSnapshotBodies", "chatSnapshotSlots", "chatSnapshots"]);
        expect(await hashesOf("maker")).not.toContain(placed.at(-1));
        expect(await hashesOf("maker")).toContain(placeless);
    });
});

describe("a run that spends its statements", () => {
    it("stops at the budget with the same page owed, and a run after it finishes to the same state", async () => {
        // 3 over the cap: a call's page read, the maker's read and two revokes are 14 statements; a third revoke does not fit 15.
        const placed = await seedPlaced("maker", CAP);
        const surplus = [
            await seed({ ago: SETTLED + 300_000, maker: "maker" }),
            await seed({ ago: SETTLED + 200_000, maker: "maker" }),
            await seed({ ago: SETTLED + 100_000, maker: "maker" }),
        ];

        const first = await page(null, 15);

        expect(first).toMatchObject({ more: true, revoked: 2 });
        expect(first.cursor).toBeNull();
        expect(await hashesOf("maker")).toHaveLength(CAP + 1);

        const rest = await repairUntilDone(15);

        expect(total(rest, "revoked")).toBe(1);
        expect(rest.at(-1)?.more).toBe(false);
        // The oldest three went, whichever call took them, and what is left is exactly what one call with room would have left.
        expect(sorted(await hashesOf("maker"))).toEqual(sorted(placed));
        expect(surplus.some((hash) => placed.includes(hash))).toBe(false);
        await expectWhole();
    });

    it("finds nothing more on a second run, and ends after the last page", async () => {
        await seedPlaced("maker", CAP);
        await seed({ ago: SETTLED + 500_000, maker: "maker" });

        const first = await repairUntilDone();
        const second = await repairUntilDone();

        expect(total(first, "revoked")).toBe(1);
        expect(total(second, "revoked") + total(second, "placed")).toBe(0);
        expect(second.at(-1)).toMatchObject({ cursor: null, more: false });
    });

    it("walks past a page of placeless links of makers that need nothing, to the one behind them that does", async () => {
        for (let index = 0; index < SNAPSHOT_REPAIR_PAGE * 2 + 3; index += 1) {
            await seed({ ago: SETTLED + 1000 + index, maker: `light-${String(index)}` });
        }

        // Written after every one of those: a run that stayed on its first page would never reach it.
        await seedPlaced("maker", CAP);
        await seed({ ago: SETTLED + 500_000, maker: "maker" });

        const pages = await repairUntilDone();

        expect(pages.length).toBeGreaterThan(2);
        expect(total(pages, "revoked")).toBe(1);
        expect(await hashesOf("maker")).toHaveLength(CAP);
    });
});

describe("the daily orphan sweep", () => {
    it("starts the repair once, from its first page, and a later page of its own chain does not", async () => {
        const jobs = (name: string) => harness.scheduler.list().filter((job) => job.functionPath?.includes(name) === true);

        await harness.run(async (context: any) => await context.runMutation(sweepOrphanSnapshotSlots, {}));

        expect(jobs("repairSnapshotMakerCaps")).toHaveLength(1);

        await harness.run(async (context: any) => await context.runMutation(sweepOrphanSnapshotSlots, { cursor: "next" }).catch(() => null));

        expect(jobs("repairSnapshotMakerCaps")).toHaveLength(1);
    });
});

describe("the repair as a job", () => {
    const jobs = () => harness.scheduler.list().filter((job) => job.functionPath?.includes("repairSnapshotMakerCaps") === true);

    it("queues its next page with the cursor while there is more, and nothing after the last", async () => {
        for (let index = 0; index < SNAPSHOT_REPAIR_PAGE + 3; index += 1) {
            await seed({ ago: SETTLED + 1000 + index, maker: `light-${String(index)}` });
        }

        const first = (await harness.run(async (context: any) => await context.runMutation(repairSnapshotMakerCaps, {}))) as {
            cursor: string | null;
            more: boolean;
        };

        expect(first.more).toBe(true);
        expect(first.cursor).not.toBeNull();
        expect(jobs()).toHaveLength(1);
        expect(jobs()[0]?.args).toEqual({ cursor: first.cursor });

        const last = (await harness.run(async (context: any) => await context.runMutation(repairSnapshotMakerCaps, { cursor: first.cursor }))) as {
            more: boolean;
        };

        expect(last.more).toBe(false);
        expect(jobs()).toHaveLength(1);
    });
});
