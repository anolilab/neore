/**
 * The sweep of places no link names (`lib/snapshot-slots.ts#reclaimOrphanSlotsPage`, run daily as `sweepOrphanSnapshotSlots`): a place a
 * create claimed and never used, and one a build that does not know places left when it removed the link. A place within its create's
 * deadline is never taken.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { SNAPSHOT_CREATE_LEASE_MS } from "./lib/snapshot-lease";
import { reclaimOrphanSlotsPage, SNAPSHOT_ORPHAN_GRACE_MS, SNAPSHOT_ORPHAN_PAGE } from "./lib/snapshot-slots";
import { sweepOrphanSnapshotSlots } from "./snapshots";

const NOW = Date.UTC(2026, 0, 15, 12);
const DAY = 24 * 60 * 60 * 1000;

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

/** One place, `claimedAt` that long before now; with `link` a link names it (as `createdBy`, which may be someone else than the place's). */
const place = async ({ ageMs, expiresAt = NOW + 7 * DAY, link, maker = "maker" }: { ageMs: number; expiresAt?: number; link?: string; maker?: string }) => {
    serial += 1;

    return (await harness.run(async (context: any) => {
        const slotId = await context.db.insert("chatSnapshotSlots", { claimedAt: NOW - ageMs, createdBy: maker, expiresAt, slot: serial });

        if (link !== undefined) {
            const bodyId = await context.db.insert("chatSnapshotBodies", { createdBy: link, expiresAt, messages: [], ownerId: link });

            await context.db.insert("chatSnapshots", {
                audience: "anyone",
                bodyId,
                createdAt: NOW - ageMs,
                createdBy: link,
                expiresAt,
                includesToolDetails: false,
                messageCount: 0,
                ownerId: link,
                slotId,
                threadId: "thread-0",
                tokenHash: `hash-${String(serial)}`,
            });
        }

        return slotId as string;
    })) as string;
};

const placesLeft = async () => {
    const { page } = (await harness.run(async (context: any) => await context.db.chatSnapshotSlots.findMany({}))) as { page: { _id: string }[] };

    return page.map((row) => row._id);
};

const reclaimPass = async () => {
    const pages: { cursor: string | null; deleted: number }[] = [];
    let cursor: string | null = null;

    do {
        const page = (await harness.run(async (context: any) => await reclaimOrphanSlotsPage(context, cursor))) as { cursor: string | null; deleted: number };

        pages.push(page);
        cursor = page.cursor;
        // Every page is its own invocation, with its own clock: the cursor must survive time passing between them.
        vi.setSystemTime(Date.now() + 1000);
    } while (cursor !== null && pages.length < 50);

    return pages;
};

describe("places no link names", () => {
    it("takes a place past its create's deadline and the margin that has no link, and leaves one with a link", async () => {
        const orphan = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS + 1000 });
        const named = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS + 1000, link: "maker" });

        await reclaimPass();

        const left = await placesLeft();

        expect(left).not.toContain(orphan);
        expect(left).toContain(named);
    });

    it("never takes a place whose create may still be writing: inside the writer deadline, or the margin after it", async () => {
        const fresh = await place({ ageMs: 1000 });
        const insideDeadline = await place({ ageMs: SNAPSHOT_CREATE_LEASE_MS - 1000 });
        const insideMargin = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS - 1000 });

        const pages = await reclaimPass();

        expect(pages.reduce((sum, page) => sum + page.deleted, 0)).toBe(0);
        expect(await placesLeft()).toEqual(expect.arrayContaining([fresh, insideDeadline, insideMargin]));
    });

    it("takes the place a moved link no longer shares a maker with: a link names its place whoever made it", async () => {
        // A link a merge moved names a place still under the guest's id (an earlier build left it so), or one already under the account.
        const underGuest = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS * 5, link: "user", maker: "guest" });
        const underAccount = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS * 5, link: "guest", maker: "user" });
        const orphan = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS * 5, maker: "guest" });

        await reclaimPass();

        const left = await placesLeft();

        expect(left).toEqual(expect.arrayContaining([underGuest, underAccount]));
        expect(left).not.toContain(orphan);
    });

    it("leaves a lapsed place to the expiry sweep, which owns it", async () => {
        const lapsed = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS * 5, expiresAt: NOW - 1 });

        const pages = await reclaimPass();

        expect(pages.reduce((sum, page) => sum + page.deleted, 0)).toBe(0);
        expect(await placesLeft()).toContain(lapsed);
    });

    it("walks past the first page: healthy places do not hold the pass in place, and the orphans behind them go", async () => {
        const healthy: string[] = [];
        const orphans: string[] = [];

        for (let index = 0; index < SNAPSHOT_ORPHAN_PAGE * 2 + 5; index += 1) {
            healthy.push(await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS + 1000 + index, link: "maker" }));
        }

        // Orphans placed so that they sort after every healthy place by expiry: a pass that stayed on its first page would never reach them.
        for (let index = 0; index < 3; index += 1) {
            orphans.push(await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS + 1000, expiresAt: NOW + 20 * DAY + index }));
        }

        const pages = await reclaimPass();

        expect(pages.length).toBeGreaterThan(2);
        expect(pages.at(-1)!.cursor).toBeNull();
        expect(pages.reduce((sum, page) => sum + page.deleted, 0)).toBe(3);

        const left = await placesLeft();

        expect(left).toEqual(expect.arrayContaining(healthy));
        expect(orphans.some((id) => left.includes(id))).toBe(false);
    });

    it("finds nothing more on a second pass", async () => {
        await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS + 1000 });
        await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS + 1000, link: "maker" });

        const first = await reclaimPass();
        const second = await reclaimPass();

        expect(first.reduce((sum, page) => sum + page.deleted, 0)).toBe(1);
        expect(second.reduce((sum, page) => sum + page.deleted, 0)).toBe(0);
        expect(await placesLeft()).toHaveLength(1);
    });

    it("runs as the daily job: the page it reclaims is the page it answers, and a last page schedules nothing", async () => {
        const orphan = await place({ ageMs: SNAPSHOT_ORPHAN_GRACE_MS + 1000 });
        const result = (await harness.run(async (context: any) => await context.runMutation(sweepOrphanSnapshotSlots, {}))) as {
            cursor: string | null;
            deleted: number;
        };

        expect(result).toEqual({ cursor: null, deleted: 1 });
        expect(await placesLeft()).not.toContain(orphan);
    });
});
