import { describe, expect, it, vi } from "vitest";

import type { ThreadActionClient } from "./thread-actions";
import { applyThreadAction, describeResult, shouldDropFromList, snoozeUntil } from "./thread-actions";

type Handler = (_function: unknown, args: never, options?: unknown) => unknown;

/** A handler that answers every call with the same value. */
const answers = (value: unknown): Handler => async () => value;

const fakeClient = (overrides: { action?: Handler; mutation?: Handler } = {}) => {
    const mutation = vi.fn<Handler>(overrides.mutation);
    const action = vi.fn<Handler>(overrides.action);

    return { action, client: { action, mutation } as unknown as ThreadActionClient, mutation };
};

describe(applyThreadAction, () => {
    it("pins each thread with its own request, and every write is online only", async () => {
        const { client, mutation } = fakeClient({ mutation: answers({ success: true }) });

        const result = await applyThreadAction(client, { kind: "pin" }, ["a", "b"]);

        expect(result).toStrictEqual({ done: ["a", "b"], failed: [] });
        expect(mutation).toHaveBeenCalledTimes(2);

        for (const call of mutation.mock.calls) {
            expect(call[2]).toStrictEqual({ onlineOnly: true });
        }
    });

    it("carries on after one thread is refused, and reports which one", async () => {
        const { client } = fakeClient({
            mutation: async (_function: unknown, args: { threadId: string }) => {
                if (args.threadId === "b") {
                    throw new Error("locked");
                }

                return { applied: true };
            },
        });

        const result = await applyThreadAction(client, { kind: "snooze", until: 5 }, ["a", "b", "c"]);

        expect(result).toStrictEqual({ done: ["a", "c"], failed: ["b"] });
    });

    it("sends the snooze time with each thread", async () => {
        const { client, mutation } = fakeClient({ mutation: answers({ applied: true }) });

        await applyThreadAction(client, { kind: "snooze", until: 1234 }, ["a"]);

        expect(mutation.mock.calls[0]?.[1]).toStrictEqual({ threadId: "a", until: 1234 });
    });

    it("archives through the update action, which is never queued", async () => {
        const { action, client, mutation } = fakeClient({ action: answers("ok") });

        const result = await applyThreadAction(client, { kind: "archive" }, ["a"]);

        expect(result.done).toStrictEqual(["a"]);
        expect(action.mock.calls[0]?.[1]).toStrictEqual({ status: "archived", threadId: "a" });
        expect(mutation).not.toHaveBeenCalled();
    });

    it("deletes all the picked threads in one request", async () => {
        const { client, mutation } = fakeClient({ mutation: answers({ deletedCount: 2, success: true }) });

        const result = await applyThreadAction(client, { kind: "delete" }, ["a", "b"]);

        expect(result).toStrictEqual({ done: ["a", "b"], failed: [] });
        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation.mock.calls[0]?.[1]).toStrictEqual({ threadIds: ["a", "b"] });
    });

    it("counts every thread as not deleted when the delete request fails", async () => {
        const { client } = fakeClient({
            mutation: async () => {
                throw new Error("offline");
            },
        });

        expect(await applyThreadAction(client, { kind: "delete" }, ["a", "b"])).toStrictEqual({ done: [], failed: ["a", "b"] });
    });
});

describe(describeResult, () => {
    it("says what was done when every thread was", () => {
        expect(describeResult({ kind: "pin" }, { done: ["a", "b", "c"], failed: [] })).toBe("Pinned 3 chats.");
        expect(describeResult({ kind: "delete" }, { done: ["a"], failed: [] })).toBe("Deleted 1 chat.");
    });

    it("says how many were done when only some were", () => {
        expect(describeResult({ kind: "archive" }, { done: ["a", "b"], failed: ["c"] })).toBe("Archived 2 of 3 chats. 1 could not be changed.");
    });

    it("says so when none could be changed", () => {
        expect(describeResult({ kind: "unpin" }, { done: [], failed: ["a", "b"] })).toBe("Could not change 2 chats.");
    });
});

describe(shouldDropFromList, () => {
    it("is true for the actions that take a chat out of the list, and no other", () => {
        expect(shouldDropFromList({ kind: "delete" })).toBe(true);
        expect(shouldDropFromList({ kind: "archive" })).toBe(true);
        expect(shouldDropFromList({ kind: "pin" })).toBe(false);
        expect(shouldDropFromList({ kind: "snooze", until: 1 })).toBe(false);
    });
});

describe(snoozeUntil, () => {
    // Wednesday 2026-12-16 14:30 local time.
    const now = new Date(2026, 11, 16, 14, 30, 0);

    it("is an hour on for an hour", () => {
        expect(snoozeUntil("hour", now)).toBe(now.getTime() + 60 * 60 * 1000);
    });

    it("is 09:00 the next day for tomorrow", () => {
        expect(snoozeUntil("tomorrow", now)).toBe(new Date(2026, 11, 17, 9, 0, 0, 0).getTime());
    });

    it("is 09:00 on the next Monday for next week, and a week on when it is already Monday", () => {
        expect(snoozeUntil("nextWeek", now)).toBe(new Date(2026, 11, 21, 9, 0, 0, 0).getTime());
        expect(snoozeUntil("nextWeek", new Date(2026, 11, 21, 8, 0, 0))).toBe(new Date(2026, 11, 28, 9, 0, 0, 0).getTime());
    });
});
