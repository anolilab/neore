/** The admin action that clears a crashed cleanup run's erasing marker: one account's erasing marker, nothing else. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: userId === "admin-1", name: userId, userId }
                : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const { clearCleanupMarker, getUserThreads, planThreadBatch } = await import("./cleanup");

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const kindsOf = async (userId: string): Promise<string[]> => {
    const { page } = await harness.run(async (context: any) => await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } }));

    return page.map((row: { kind: string }) => row.kind);
};

describe("clearCleanupMarker", () => {
    it("clears the named account's erasing marker, and nothing else", async () => {
        await harness.run(async (context: any) => {
            await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", leaseId: "run-crashed", userId: "user-a" });
            await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "merging", userId: "user-a" });
            await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", leaseId: "run-other", userId: "user-b" });
            // The account deletion's marker names no run: it is its workflow's to end, never this action's.
            await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", userId: "user-c" });
        });

        expect(await harness.withIdentity({ userId: "admin-1" } as never).mutation(clearCleanupMarker as never, { userId: "user-a" } as never)).toStrictEqual({
            cleared: 1,
            live: 0,
        });
        expect(await kindsOf("user-a")).toStrictEqual(["merging"]);
        expect(await kindsOf("user-b")).toStrictEqual(["erasing"]);
        expect(await harness.withIdentity({ userId: "admin-1" } as never).mutation(clearCleanupMarker as never, { userId: "user-c" } as never)).toStrictEqual({
            cleared: 0,
            live: 0,
        });
        expect(await kindsOf("user-c")).toStrictEqual(["erasing"]);
    });

    it("refuses a caller who is not an admin", async () => {
        await expect(
            harness.withIdentity({ userId: "member" } as never).mutation(clearCleanupMarker as never, { userId: "user-a" } as never),
        ).rejects.toMatchObject({
            code: "FORBIDDEN",
        });
    });

    it("leaves a marker whose run showed a sign of life lately, and counts it", async () => {
        await harness.run(async (context: any) => {
            await context.db.insert("accountMoves", { createdAt: Date.now(), kind: "erasing", leaseId: "run-working", userId: "user-live" });
        });

        expect(
            await harness.withIdentity({ userId: "admin-1" } as never).mutation(clearCleanupMarker as never, { userId: "user-live" } as never),
        ).toStrictEqual({
            cleared: 0,
            live: 1,
        });
        expect(await kindsOf("user-live")).toStrictEqual(["erasing"]);
    });

    it("keeps a marker whose deletion had begun, however old, and still clears one whose deletion never began", async () => {
        await harness.run(async (context: any) => {
            await context.db.insert("accountMoves", { createdAt: 1, deletionBegunAt: 2, kind: "erasing", leaseId: "resumable", userId: "user-partial" });
            await context.db.insert("accountMoves", { createdAt: 1, kind: "erasing", leaseId: "run-crashed", userId: "user-fresh" });
        });

        const admin = harness.withIdentity({ userId: "admin-1" } as never);

        expect(await admin.mutation(clearCleanupMarker as never, { userId: "user-partial" } as never)).toStrictEqual({ cleared: 0, live: 1 });
        expect(await kindsOf("user-partial")).toStrictEqual(["erasing"]);
        expect(await admin.mutation(clearCleanupMarker as never, { userId: "user-fresh" } as never)).toStrictEqual({ cleared: 1, live: 0 });
        expect(await kindsOf("user-fresh")).toStrictEqual([]);
    });
});

describe("planThreadBatch", () => {
    it("takes every thread in one pass when they fit with the tail, so a guest with a few hundred threads is erased", () => {
        expect(planThreadBatch(0, 600)).toStrictEqual({ batch: 0, complete: true });
        expect(planThreadBatch(294, 600)).toStrictEqual({ batch: 294, complete: true });
    });

    it("takes a batch within the budget and keeps the guest when more are left, and so goes on over several passes", () => {
        let left = 1000;
        let passes = 0;

        while (left > 0) {
            const plan = planThreadBatch(left, 600);

            expect(plan.batch).toBeGreaterThan(0);
            left -= plan.batch;
            passes += 1;

            if (plan.complete) {
                break;
            }
        }

        expect(left).toBe(0);
        expect(passes).toBeGreaterThan(1);
    });

    it("takes none when the budget is spent", () => {
        expect(planThreadBatch(5, 0)).toStrictEqual({ batch: 0, complete: false });
    });

    it("takes a read that came back full as possibly incomplete, however large the budget has become, and one below the limit as whole", () => {
        // The same read size and a budget that changes between the two: only the read decides.
        expect(planThreadBatch(300, 5000, 1, true).complete).toBe(false);
        expect(planThreadBatch(300, 600, 1, true).complete).toBe(false);
        expect(planThreadBatch(299, 5000, 1, false).complete).toBe(true);
        // Below the limit but past what a pass can finish: still incomplete, by the budget.
        expect(planThreadBatch(299, 100, 1, false).complete).toBe(false);
    });
});

describe("getUserThreads", () => {
    const seed = async (): Promise<void> => {
        await harness.run(async (context: any) => {
            for (let index = 0; index < 5; index += 1) {
                await context.db.insert("threads", { status: "active", title: `a large chat ${String(index)}`.repeat(50), updatedAt: 1, userId: "guest" });
            }

            await context.db.insert("threads", { status: "active", title: "someone else's", updatedAt: 1, userId: "other" });
        });
    };
    const read = async (limit: number) =>
        (await harness.run(async (context: any) => await context.runQuery(getUserThreads, { limit, userId: "guest" }))) as {
            isDone: boolean;
            threads: Record<string, unknown>[];
        };

    it("reads no more rows than the limit, as ids only, and says the page was not the last", async () => {
        await seed();

        const page = await read(3);

        expect(page.threads).toHaveLength(3);
        expect(page.isDone).toBe(false);
        // Nothing but the id comes back.
        expect(page.threads.every((row) => Object.keys(row).length === 1 && typeof row["_id"] === "string")).toBe(true);
    });

    it("says a page that holds the rest is the last, whether it is short of the limit or exactly at it", async () => {
        await seed();

        const short = await read(10);
        const exact = await read(5);
        const cut = await read(4);

        expect([short.isDone, exact.isDone, cut.isDone]).toStrictEqual([true, true, false]);
    });
});
