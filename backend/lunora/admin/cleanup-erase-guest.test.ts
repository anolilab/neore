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
        responses.set(THREADS, () => threadsOf(2));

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
        responses.set(THREADS, () => threadsOf(1));
        responses.set(DELETE_THREAD, () => {
            throw new Error("a suggestion is being sent");
        });

        await expect(eraseGuest("user-1" as never, { calls: 600 })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(calls).not.toContain(HOSTS);
    });
});
