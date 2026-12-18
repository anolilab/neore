/** What a cleanup pass deletes, and when: a guest that is kept keeps its callback-host approvals and revocations. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { calls, responses } = vi.hoisted(() => {
    return { calls: [] as string[], responses: new Map<string, (args: Record<string, unknown>) => unknown>() };
});

vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (reference: { __lunoraRef: string }, args: Record<string, unknown>) => {
            calls.push(reference.__lunoraRef);

            const respond = responses.get(reference.__lunoraRef);

            return respond === undefined ? null : respond(args);
        },
    };
});

const { eraseGuest } = await import("./cleanup");

const BEGIN = "admin_cleanup:beginCleanupErasure";
const COUNT = "admin_cleanup:countWebhookRows";
const THREADS = "admin_cleanup:getUserThreads";
const HEARTBEAT = "admin_cleanup:heartbeatCleanupErasure";
const DELETE_THREAD = "agent_threads:deleteAllForThreadIdAsync";
const HOSTS = "admin_cleanup:cleanupEraseHosts";
const CASCADE = "admin_cleanup:cleanupCascadeDelete";
const RECORD = "admin_cleanup:cleanupDeleteUserRecord";
const BEGIN_DELETING = "admin_cleanup:cleanupBeginDeleting";
const KEEP = "admin_cleanup:cleanupKeepMarker";
const LEFTOVERS = "admin_cleanup:userChatLeftovers";
const RELEASE = "lib_account_moves:endAccountMoveFor";

const threadsOf = (count: number) =>
    Array.from({ length: count }, (_value, index) => {
        return { _id: `thread-${String(index)}` };
    });

/** A thread store the delete really empties, as a finished deletion does. */
const storeOf = (count: number) => {
    const store = { threads: threadsOf(count) };

    responses.set(THREADS, (args) => {
        const limit = Number(args["limit"] ?? store.threads.length);

        return { isDone: store.threads.length <= limit, threads: store.threads.slice(0, limit) };
    });
    responses.set(DELETE_THREAD, (args) => {
        store.threads = store.threads.filter((thread) => thread._id !== args["threadId"]);

        return { isDone: true };
    });

    return store;
};

beforeEach(() => {
    calls.length = 0;
    responses.clear();
    responses.set(BEGIN, () => {
        return { deletionBegun: false, started: true };
    });
    responses.set(COUNT, () => {
        return { hosts: 3, revocations: 2 };
    });
    responses.set(HEARTBEAT, () => {
        return { held: true };
    });
    responses.set(DELETE_THREAD, () => {
        return { isDone: true };
    });
    responses.set(HOSTS, () => {
        return { hasMore: false, held: true };
    });
    responses.set(CASCADE, () => {
        return { held: true };
    });
    responses.set(RECORD, () => {
        return { held: true };
    });
    responses.set(LEFTOVERS, () => {
        return { pins: false };
    });
    responses.set(BEGIN_DELETING, () => {
        return { held: true };
    });
});

describe("eraseGuest", () => {
    it("erases the approvals and revocations after the threads and before the cascade, when it goes all the way", async () => {
        storeOf(2);

        expect(await eraseGuest("user-1" as never, { calls: 600 })).toBe("deleted");

        const order = [DELETE_THREAD, HOSTS, CASCADE, RECORD].map((reference) => calls.indexOf(reference));

        expect(order.every((index) => index >= 0)).toBe(true);
        expect(order).toStrictEqual(order.toSorted((first, second) => first - second));
    });

    it("keeps the approvals and revocations of a guest that is kept because its threads do not all fit this pass", async () => {
        responses.set(THREADS, () => {
            return { isDone: true, threads: threadsOf(400) };
        });

        expect(await eraseGuest("user-1" as never, { calls: 600 })).toBe("kept");
        expect(calls).toContain(DELETE_THREAD);
        expect(calls).not.toContain(HOSTS);
        expect(calls).not.toContain(CASCADE);
    });

    it("keeps the approvals and revocations of a guest kept because the budget cannot hold the pass, and deletes nothing", async () => {
        responses.set(THREADS, () => {
            return { isDone: true, threads: threadsOf(3) };
        });

        expect(await eraseGuest("user-1" as never, { calls: 6 })).toBe("kept");
        expect(calls).not.toContain(HOSTS);
        expect(calls).not.toContain(DELETE_THREAD);
    });

    it("deletes threads in a fresh pass for a guest whose threads fill the budget to the last call", async () => {
        // 600 - 5 base = 595 left, one host batch: a full pass for 292 threads would need 596 (the deletion-start call included).
        const store = storeOf(292);

        expect(await eraseGuest("user-1" as never, { calls: 600 })).toBe("kept");
        expect(calls).toContain(BEGIN_DELETING);
        expect(calls.filter((reference) => reference === DELETE_THREAD)).toHaveLength(292);
        expect(store.threads).toHaveLength(0);
    });

    it("keeps them too when a thread is refused", async () => {
        storeOf(1);
        responses.set(DELETE_THREAD, () => {
            throw new Error("a suggestion is being sent");
        });

        await expect(eraseGuest("user-1" as never, { calls: 600 })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(calls).not.toContain(HOSTS);
    });

    it("reads the threads again with fewer rows when a page passes the read limit, and still deletes them in that pass", async () => {
        const store = storeOf(40);
        const limits: number[] = [];
        const page = responses.get(THREADS) as (args: Record<string, unknown>) => unknown;
        const budget = { calls: 600 };

        responses.set(THREADS, (args) => {
            limits.push(Number(args["limit"]));

            // Pages over 20 rows hold chats too large to read in one transaction.
            if (Number(args["limit"]) > 20) {
                throw Object.assign(new Error("this transaction read 40000000 bytes, over the 33554432-byte limit"), { code: "TRANSACTION_LIMIT_EXCEEDED" });
            }

            return page(args);
        });

        expect(await eraseGuest("user-1" as never, budget)).toBe("kept");
        // 297 rows (the budget after the base, halved) fail, then 148, 74, 37 fail... until a page of 20 or fewer goes through.
        expect(limits.slice(0, 4)).toStrictEqual([297, 148, 74, 37]);
        expect(limits.at(-1)).toBeLessThanOrEqual(20);
        expect(calls.filter((reference) => reference === DELETE_THREAD).length).toBeGreaterThan(0);
        expect(store.threads.length).toBeLessThan(40);
        // The page that went through was not the last, so the guest stays for the next pass.
        expect(calls).not.toContain(RECORD);
    });

    it("charges each read that is tried again to the budget", async () => {
        storeOf(2);

        const plain = { calls: 600 };

        await eraseGuest("user-1" as never, plain);
        calls.length = 0;
        storeOf(2);

        const budget = { calls: 600 };
        let failures = 2;
        const page = responses.get(THREADS) as (args: Record<string, unknown>) => unknown;

        responses.set(THREADS, (args) => {
            if (failures > 0) {
                failures -= 1;

                throw Object.assign(new Error("over the limit"), { code: "TRANSACTION_LIMIT_EXCEEDED" });
            }

            return page(args);
        });

        expect(await eraseGuest("user-1" as never, budget)).toBe("deleted");
        expect(calls.filter((reference) => reference === THREADS)).toHaveLength(4);
        // The two reads that were tried again cost a call each, over a pass that read once.
        expect(budget.calls).toBe(plain.calls - 2);
    });

    it("throws a read error that is not the read limit, and one that stays over the limit with a single row", async () => {
        responses.set(THREADS, () => {
            throw Object.assign(new Error("the shard is down"), { code: "INTERNAL" });
        });

        await expect(eraseGuest("user-1" as never, { calls: 600 })).rejects.toMatchObject({ code: "INTERNAL" });
        expect(calls.filter((reference) => reference === THREADS)).toHaveLength(1);
        expect(calls).not.toContain(DELETE_THREAD);

        calls.length = 0;
        responses.set(THREADS, () => {
            throw Object.assign(new Error("over the limit"), { code: "TRANSACTION_LIMIT_EXCEEDED" });
        });

        await expect(eraseGuest("user-1" as never, { calls: 600 })).rejects.toMatchObject({ code: "TRANSACTION_LIMIT_EXCEEDED" });
        // 297 rows, halved down to one: 297, 148, 74, 37, 18, 9, 4, 2, 1.
        expect(calls.filter((reference) => reference === THREADS)).toHaveLength(9);
        expect(calls).not.toContain(DELETE_THREAD);
    });

    it("erases a guest with more threads than one pass can take over several passes, and the approvals stay until the threads are gone", async () => {
        let threads = threadsOf(1500);
        let deleted = false;

        const limits: number[] = [];
        const lengths: number[] = [];

        // The read honours its limit, as the query does: no pass reads the guest's whole history.
        responses.set(THREADS, (args) => {
            const limit = Number(args["limit"]);
            const page = threads.slice(0, limit);

            limits.push(limit);
            lengths.push(page.length);

            return { isDone: threads.length <= limit, threads: page };
        });
        responses.set(DELETE_THREAD, (args) => {
            threads = threads.filter((thread) => thread._id !== args["threadId"]);

            return { isDone: true };
        });
        responses.set(RECORD, () => {
            deleted = true;

            return { held: true };
        });
        // A history that would not itself fit the budget: it must not keep the guest from moving.
        responses.set(COUNT, () => {
            return { hosts: 30_000, revocations: 0 };
        });

        let passes = 0;
        const hostsCalledWhileThreadsLeft: boolean[] = [];

        while (!deleted && passes < 20) {
            const before = calls.filter((reference) => reference === HOSTS).length;
            const left = threads.length;

            await eraseGuest("user-1" as never, { calls: 600 });

            passes += 1;

            if (left > 0 && threads.length > 0) {
                hostsCalledWhileThreadsLeft.push(calls.filter((reference) => reference === HOSTS).length > before);
            }
        }

        expect(deleted).toBe(true);
        expect(passes).toBeGreaterThan(1);
        // Exact reads per pass for 1,500 threads and a budget of 600: five passes read a full page of 297 (the budget after the base, halved)
        // and delete 296 of it (two calls are kept back: the marker's note that deletion began, and its keep); the sixth reads the last 20, which the read says are the last, and finishes; the check read finds none.
        expect(limits).toStrictEqual([297, 297, 297, 297, 297, 297, 1]);
        expect(lengths).toStrictEqual([297, 297, 297, 297, 297, 20, 0]);
        expect(passes).toBe(6);
        expect(threads).toHaveLength(0);
        // No pass that left threads behind touched the approvals.
        expect(hostsCalledWhileThreadsLeft.every((called) => !called)).toBe(true);
    });

    it("keeps the guest when a thread delete resolves while its chats remain, as one that only schedules the rest does", async () => {
        const store = storeOf(2);

        // Resolves, but removes nothing: the rest of the deletion is a scheduled job.
        responses.set(DELETE_THREAD, () => {
            return { isDone: false };
        });

        expect(await eraseGuest("user-1" as never, { calls: 600 })).toBe("kept");
        expect(store.threads).toHaveLength(2);
        expect(calls).not.toContain(HOSTS);
        expect(calls).not.toContain(CASCADE);
        expect(calls).not.toContain(RECORD);
    });

    it.each([
        ["a pass that finishes", 20, { hosts: 250, revocations: 120 }],
        ["a pass that takes a batch and keeps the guest", 1500, { hosts: 5, revocations: 0 }],
        ["a pass with nothing to delete", 0, { hosts: 0, revocations: 0 }],
    ])("makes no more cross-shard calls than it reserved: %s", async (_name, threadCount, counts) => {
        storeOf(threadCount);
        responses.set(COUNT, () => counts);

        const budget = { calls: 600 };

        await eraseGuest("user-1" as never, budget);

        // Every call was taken from the budget before it was made.
        expect(calls.length).toBeLessThanOrEqual(600 - budget.calls);
    });

    it("charges the lease request of a guest it refuses, and gives back only the calls it did not make", async () => {
        responses.set(BEGIN, () => {
            return { deletionBegun: false, started: false };
        });

        const budget = { calls: 600 };

        expect(await eraseGuest("user-1" as never, budget)).toBe("kept");
        expect(budget.calls).toBe(599);
        expect(calls).toStrictEqual([BEGIN]);
    });

    it("keeps its erasing marker for the next pass when it defers after a thread deletion has begun", async () => {
        responses.set(THREADS, () => {
            return { isDone: false, threads: threadsOf(400) };
        });

        expect(await eraseGuest("user-1" as never, { calls: 600 })).toBe("kept");
        expect(calls).toContain(DELETE_THREAD);
        expect(calls).toContain(KEEP);
        expect(calls).not.toContain(RELEASE);
    });

    it("releases its marker when it defers before any deletion has begun", async () => {
        responses.set(THREADS, () => {
            return { isDone: true, threads: threadsOf(3) };
        });

        expect(await eraseGuest("user-1" as never, { calls: 6 })).toBe("kept");
        expect(calls).not.toContain(DELETE_THREAD);
        expect(calls).toContain(RELEASE);
        expect(calls).not.toContain(KEEP);
    });

    it("keeps the guest, and its marker, when its thread rows are gone but its pins remain", async () => {
        storeOf(2);
        responses.set(LEFTOVERS, () => {
            return { pins: true };
        });

        expect(await eraseGuest("user-1" as never, { calls: 600 })).toBe("kept");
        expect(calls).not.toContain(HOSTS);
        expect(calls).not.toContain(CASCADE);
        expect(calls).not.toContain(RECORD);
        expect(calls).toContain(KEEP);
    });

    it("keeps the marker it took over from a pass that had begun deleting, when it defers before deleting anything itself", async () => {
        responses.set(BEGIN, () => {
            return { deletionBegun: true, started: true };
        });
        responses.set(THREADS, () => {
            return { isDone: true, threads: threadsOf(3) };
        });

        expect(await eraseGuest("user-1" as never, { calls: 6 })).toBe("kept");
        expect(calls).not.toContain(DELETE_THREAD);
        expect(calls).toContain(KEEP);
        expect(calls).not.toContain(RELEASE);
    });
});
