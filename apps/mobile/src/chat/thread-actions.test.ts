import { describe, expect, it, vi } from "vitest";

import type { ThreadActionClient } from "./thread-actions";
import { applyThreadAction, describeResult, shouldDropFromList } from "./thread-actions";

type Handler = (_function: unknown, args: never, options?: unknown) => unknown;

/** A handler that answers every call with the same value. */
const answers
    = (value: unknown): Handler =>
        async () =>
            value;

const fakeClient = (overrides: { action?: Handler; mutation?: Handler } = {}) => {
    const mutation = vi.fn<Handler>(overrides.mutation);
    const action = vi.fn<Handler>(overrides.action);

    return { action, client: { action, mutation } as unknown as ThreadActionClient, mutation };
};

describe(applyThreadAction, () => {
    it("pins each thread with its own request, and every write is online only", async () => {
        const { client, mutation } = fakeClient({ mutation: answers({ success: true }) });

        const result = await applyThreadAction(client, { kind: "pin" }, ["a", "b"]);

        expect(result).toStrictEqual({ done: ["a", "b"], failed: [], skipped: [], unsent: [] });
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

        expect(result).toStrictEqual({ done: ["a", "c"], failed: ["b"], skipped: [], unsent: [] });
    });

    it("sends the snooze time and one choice time with every thread, so the server orders them by the choice", async () => {
        const { client, mutation } = fakeClient({ mutation: answers({ applied: true }) });

        await applyThreadAction(client, { kind: "snooze", until: 1234 }, ["a", "b"], 99);

        expect(mutation.mock.calls.map((call) => call[1])).toStrictEqual([
            { chosenAt: 99, threadId: "a", until: 1234 },
            { chosenAt: 99, threadId: "b", until: 1234 },
        ]);
    });

    it("sends the choice time with a wake too", async () => {
        const { client, mutation } = fakeClient({ mutation: answers({ applied: true }) });

        await applyThreadAction(client, { kind: "unsnooze" }, ["a"], 99);

        expect(mutation.mock.calls[0]?.[1]).toStrictEqual({ chosenAt: 99, threadId: "a" });
    });

    it("keeps a snooze the server dropped for a newer choice out of the done threads", async () => {
        const { client } = fakeClient({
            mutation: async (_function: unknown, args: { threadId: string }) => { return { applied: args.threadId !== "b" }; },
        });

        const result = await applyThreadAction(client, { kind: "snooze", until: 5 }, ["a", "b"]);

        expect(result).toStrictEqual({ done: ["a"], failed: [], skipped: ["b"], unsent: [] });
    });

    it("tells apart the chats with no open pull request to wait for, which stay as they were", async () => {
        const { client } = fakeClient({
            mutation: async (_function: unknown, args: { threadId: string }) => {
                const isPlain = args.threadId === "b";

                return { applied: !isPlain, ...isPlain && { reason: "no_open_pull_request" } };
            },
        });
        const action = { kind: "snooze", until: "pullRequestChange" } as const;
        const result = await applyThreadAction(client, action, ["a", "b"]);

        expect(result).toStrictEqual({ done: ["a"], failed: [], skipped: [], unsent: [], withoutPullRequest: ["b"] });
        expect(describeResult(action, result)).toBe("Snoozed 1 of 2 chats. 1 with no open pull request left as before.");
    });

    it("stops at the request limit: the chat that hit it failed, the ones after it were never sent, an earlier refusal stays failed", async () => {
        const { client, mutation } = fakeClient({
            mutation: async (_function: unknown, args: { threadId: string }) => {
                if (args.threadId === "a") {
                    throw new Error("locked");
                }

                if (args.threadId === "c") {
                    throw Object.assign(new Error("Slow down"), { data: { code: "TOO_MANY_REQUESTS" } });
                }

                return {};
            },
        });

        const result = await applyThreadAction(client, { kind: "pin" }, ["a", "b", "c", "d", "e"]);

        expect(result).toStrictEqual({ done: ["b"], failed: ["a", "c"], isLimited: true, skipped: [], unsent: ["d", "e"] });
        expect(mutation).toHaveBeenCalledTimes(3);
    });

    it("archives through the update action, which is never queued", async () => {
        const { action, client, mutation } = fakeClient({ action: answers("ok") });

        const result = await applyThreadAction(client, { kind: "archive" }, ["a"]);

        expect(result.done).toStrictEqual(["a"]);
        expect(action.mock.calls[0]?.[1]).toStrictEqual({ status: "archived", threadId: "a" });
        expect(mutation).not.toHaveBeenCalled();
    });

    it("deletes a few picked threads in one request", async () => {
        const { client, mutation } = fakeClient({ mutation: answers({ deletedCount: 2, success: true }) });

        const result = await applyThreadAction(client, { kind: "delete" }, ["a", "b"]);

        expect(result).toStrictEqual({ done: ["a", "b"], failed: [], skipped: [], unsent: [] });
        expect(mutation).toHaveBeenCalledTimes(1);
        expect(mutation.mock.calls[0]?.[1]).toStrictEqual({ threadIds: ["a", "b"] });
        expect(mutation.mock.calls[0]?.[2]).toStrictEqual({ onlineOnly: true });
    });

    it("sends a large delete in requests of at most 25 chats, as the server refuses more than 32 at once", async () => {
        const ids = Array.from({ length: 60 }, (_, index) => `t${String(index)}`);
        const { client, mutation } = fakeClient({
            mutation: async (_function: unknown, args: { threadIds: string[] }) => { return { deletedCount: args.threadIds.length, success: true }; },
        });

        const result = await applyThreadAction(client, { kind: "delete" }, ids);

        expect(mutation.mock.calls.map((call) => (call[1] as { threadIds: string[] }).threadIds.length)).toStrictEqual([25, 25, 10]);
        expect(result.done).toStrictEqual(ids);
    });

    it("confirms only the requests that deleted all their chats, and says how many went in all", async () => {
        const ids = Array.from({ length: 30 }, (_, index) => `t${String(index)}`);
        let call = 0;
        const { client } = fakeClient({
            mutation: async (_function: unknown, args: { threadIds: string[] }) => {
                call += 1;

                return { deletedCount: call === 1 ? args.threadIds.length : 3, success: true };
            },
        });

        const result = await applyThreadAction(client, { kind: "delete" }, ids);

        expect(result.done).toHaveLength(25);
        expect(result.failed).toHaveLength(5);
        expect(result.deletedCount).toBe(28);
    });

    it("confirms exactly the chats the server names as deleted", async () => {
        const { client } = fakeClient({ mutation: answers({ deletedCount: 2, deletedIds: ["a", "c"], success: true }) });

        const result = await applyThreadAction(client, { kind: "delete" }, ["a", "b", "c"]);

        expect(result).toStrictEqual({ done: ["a", "c"], failed: ["b"], skipped: [], unsent: [] });
    });

    it("stops a large delete at the request limit and reports the requests it did not send", async () => {
        const ids = Array.from({ length: 60 }, (_, index) => `t${String(index)}`);
        let call = 0;
        const { client, mutation } = fakeClient({
            mutation: async (_function: unknown, args: { threadIds: string[] }) => {
                call += 1;

                if (call === 2) {
                    throw Object.assign(new Error("Slow down"), { data: { code: "TOO_MANY_REQUESTS" } });
                }

                return { deletedCount: args.threadIds.length, success: true };
            },
        });

        const result = await applyThreadAction(client, { kind: "delete" }, ids);

        expect(mutation).toHaveBeenCalledTimes(2);
        expect(result.done).toHaveLength(25);
        expect(result.failed).toHaveLength(25);
        expect(result.unsent).toHaveLength(10);
        expect(result.isLimited).toBe(true);
    });

    it("still asks for the list to be read again when the server deleted none, as the chats may be gone already", async () => {
        const { client } = fakeClient({ mutation: answers({ deletedCount: 0, success: true }) });

        const result = await applyThreadAction(client, { kind: "delete" }, ["a"]);

        expect(result.deletedCount).toBe(0);
        expect(result.failed).toStrictEqual(["a"]);
    });

    it("confirms none of them when the server deleted fewer than it was asked to, as it does not say which", async () => {
        const { client } = fakeClient({ mutation: answers({ deletedCount: 1, success: true }) });

        expect(await applyThreadAction(client, { kind: "delete" }, ["a", "b"])).toStrictEqual({
            deletedCount: 1,
            done: [],
            failed: ["a", "b"],
            skipped: [],
            unsent: [],
        });
    });

    it("counts every thread as not deleted when the delete request fails", async () => {
        const { client } = fakeClient({
            mutation: async () => {
                throw new Error("offline");
            },
        });

        expect(await applyThreadAction(client, { kind: "delete" }, ["a", "b"])).toStrictEqual({ done: [], failed: ["a", "b"], skipped: [], unsent: [] });
    });

    describe("a chat a model request is still being sent for", () => {
        const runDelete = async (client: ThreadActionClient, ids: string[]) => {
            vi.useFakeTimers();

            try {
                const result = applyThreadAction(client, { kind: "delete" }, ids);

                await vi.advanceTimersByTimeAsync(30_000);

                return await result;
            } finally {
                vi.useRealTimers();
            }
        };

        it("is asked for again after a wait, and only that chat, and then goes", async () => {
            const busyRounds = [["b"], []];
            const { client, mutation } = fakeClient({
                mutation: async (_function: unknown, args: { threadIds: string[] }) => {
                    const busy = busyRounds.shift() ?? [];

                    return { busyIds: busy, deletedCount: args.threadIds.length - busy.length, deletedIds: args.threadIds.filter((id) => !busy.includes(id)), success: true };
                },
            });

            const result = await runDelete(client, ["a", "b"]);

            expect(result).toStrictEqual({ done: ["a", "b"], failed: [], skipped: [], unsent: [] });
            expect(mutation.mock.calls.map((call) => call[1])).toStrictEqual([{ threadIds: ["a", "b"] }, { threadIds: ["b"] }]);
        });

        it("is in `failed` when it is still busy after the last wait", async () => {
            const { client } = fakeClient({
                mutation: async (_function: unknown, args: { threadIds: string[] }) => {
                    return {
                        busyIds: args.threadIds.filter((id) => id === "b"),
                        deletedCount: args.threadIds.filter((id) => id !== "b").length,
                        deletedIds: args.threadIds.filter((id) => id !== "b"),
                        success: true,
                    };
                },
            });

            expect(await runDelete(client, ["a", "b"])).toStrictEqual({ done: ["a"], failed: ["b"], skipped: [], unsent: [] });
        });

        it("is not asked for again when the server left it out for another reason", async () => {
            const { client, mutation } = fakeClient({ mutation: answers({ busyIds: [], deletedCount: 1, deletedIds: ["a"], success: true }) });

            expect(await runDelete(client, ["a", "z"])).toStrictEqual({ done: ["a"], failed: ["z"], skipped: [], unsent: [] });
            expect(mutation).toHaveBeenCalledTimes(1);
        });
    });
});

describe(describeResult, () => {
    it("says what was done when every thread was", () => {
        expect(describeResult({ kind: "pin" }, { done: ["a", "b", "c"], failed: [], skipped: [], unsent: [] })).toBe("Pinned 3 chats.");
        expect(describeResult({ kind: "delete" }, { done: ["a"], failed: [], skipped: [], unsent: [] })).toBe("Deleted 1 chat.");
    });

    it("says how many were done when only some were", () => {
        expect(describeResult({ kind: "archive" }, { done: ["a", "b"], failed: ["c"], skipped: [], unsent: [] })).toBe("Archived 2 of 3 chats. 1 could not be changed.");
    });

    it("says so when none could be changed", () => {
        expect(describeResult({ kind: "unpin" }, { done: [], failed: ["a", "b"], skipped: [], unsent: [] })).toBe("Could not change 2 chats.");
    });

    it("says that choices were dropped for a newer one made elsewhere", () => {
        expect(describeResult({ kind: "snooze", until: 1 }, { done: ["a"], failed: [], skipped: ["b"], unsent: [] })).toBe(
            "Snoozed 1 of 2 chats. 1 already changed on another device.",
        );
        expect(describeResult({ kind: "unsnooze" }, { done: [], failed: [], skipped: ["a"], unsent: [] })).toBe("1 already changed on another device.");
    });

    it("says that the request limit stopped the batch, and how many were not sent", () => {
        expect(describeResult({ kind: "pin" }, { done: ["a"], failed: ["b"], isLimited: true, skipped: [], unsent: ["c", "d"] })).toBe(
            "Pinned 1 of 4 chats. 1 could not be changed. Too many changes at once: 2 not sent. Try again in a minute.",
        );
        expect(describeResult({ kind: "pin" }, { done: [], failed: ["a"], isLimited: true, skipped: [], unsent: [] })).toBe(
            "1 could not be changed. Too many changes at once. Try again in a minute.",
        );
    });

    it("adds the request limit to a delete that removed fewer than asked", () => {
        expect(describeResult({ kind: "delete" }, { deletedCount: 25, done: ["a"], failed: ["b"], isLimited: true, skipped: [], unsent: ["c", "d"] })).toBe(
            "Deleted 25 of 4 chats. Too many changes at once: 2 not sent. Try again in a minute. The list is being read again to show which remain.",
        );
    });

    it("says how many a delete removed when it removed fewer than asked", () => {
        expect(describeResult({ kind: "delete" }, { deletedCount: 1, done: [], failed: ["a", "b"], skipped: [], unsent: [] })).toBe(
            "Deleted 1 of 2 chats. The list is being read again to show which remain.",
        );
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
