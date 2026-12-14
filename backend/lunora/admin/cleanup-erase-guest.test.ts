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

const threadsOf = (count: number) =>
    Array.from({ length: count }, (_value, index) => {
        return { _id: `thread-${String(index)}` };
    });

/** A thread store the delete really empties, as a finished deletion does. */
const storeOf = (count: number) => {
    const store = { threads: threadsOf(count) };

    responses.set(THREADS, (args) => store.threads.slice(0, Number(args["limit"] ?? store.threads.length)));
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
        return { started: true };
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
        responses.set(THREADS, () => threadsOf(400));

        expect(await eraseGuest("user-1" as never, { calls: 600 })).toBe("kept");
        expect(calls).toContain(DELETE_THREAD);
        expect(calls).not.toContain(HOSTS);
        expect(calls).not.toContain(CASCADE);
    });

    it("keeps the approvals and revocations of a guest kept because the budget cannot hold the pass, and deletes nothing", async () => {
        responses.set(THREADS, () => threadsOf(3));

        expect(await eraseGuest("user-1" as never, { calls: 6 })).toBe("kept");
        expect(calls).not.toContain(HOSTS);
        expect(calls).not.toContain(DELETE_THREAD);
    });

    it("keeps them too when a thread is refused", async () => {
        storeOf(1);
        responses.set(DELETE_THREAD, () => {
            throw new Error("a suggestion is being sent");
        });

        await expect(eraseGuest("user-1" as never, { calls: 600 })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(calls).not.toContain(HOSTS);
    });

    it("erases a guest with more threads than one pass can take over several passes, and the approvals stay until the threads are gone", async () => {
        let threads = threadsOf(1500);
        let deleted = false;

        const limits: number[] = [];
        const lengths: number[] = [];

        // The read honours its limit, as the query does: no pass reads the guest's whole history.
        responses.set(THREADS, (args) => {
            const page = threads.slice(0, Number(args["limit"]));

            limits.push(Number(args["limit"]));
            lengths.push(page.length);

            return page;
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
        // More threads than one read page, and every read was a bounded page.
        expect(limits.every((limit) => limit <= 300)).toBe(true);
        expect(Math.max(...lengths)).toBeLessThanOrEqual(300);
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
});
