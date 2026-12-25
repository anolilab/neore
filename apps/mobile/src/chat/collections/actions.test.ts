import { describe, expect, it, vi } from "vitest";

import type { CollectionClient } from "./actions";
import { archiveAll, createCollection, deleteCollection, fileThreads, MAX_CHATS_PER_CALL, restoreAll, snoozeAll, updateCollection } from "./actions";

type Handler = (_function: unknown, args: never, options?: unknown) => unknown;

const fakeClient = (handler: Handler) => {
    const mutation = vi.fn<Handler>(handler);

    return { client: { mutation } as unknown as CollectionClient, mutation };
};

const ids = (count: number): string[] => Array.from({ length: count }, (_value, index) => `t${String(index)}`);

describe("fileThreads", () => {
    it("files a selection larger than the backend's cap in calls of at most the cap", async () => {
        const { client, mutation } = fakeClient(async (_function: unknown, args: { threadIds: string[] }) => {
            return { applied: args.threadIds, refused: [] };
        });

        const result = await fileThreads(client, ids(60), "c1");

        expect(mutation.mock.calls.map((call) => (call[1] as { threadIds: string[] }).threadIds.length)).toEqual([MAX_CHATS_PER_CALL, MAX_CHATS_PER_CALL, 10]);
        expect(result.applied).toHaveLength(60);
        expect(result.refused).toEqual([]);
    });

    it("takes chats out of a collection with a null id, and reports what the backend refused", async () => {
        const { client, mutation } = fakeClient(async () => {
            return { applied: ["a"], refused: [{ code: "not_root", threadId: "b" }] };
        });

        const result = await fileThreads(client, ["a", "b"], null);

        expect(mutation.mock.calls[0]?.[1]).toMatchObject({ collectionId: null });
        expect(result).toMatchObject({ applied: ["a"], refused: [{ code: "not_root", threadId: "b" }] });
    });

    it("leaves the chats of a failed call in `failed` and still sends the next call", async () => {
        let calls = 0;
        const { client } = fakeClient(async (_function: unknown, args: { threadIds: string[] }) => {
            calls += 1;

            if (calls === 1) {
                throw new Error("down");
            }

            return { applied: args.threadIds, refused: [] };
        });

        const result = await fileThreads(client, ids(30), "c1");

        expect(result.failed).toHaveLength(MAX_CHATS_PER_CALL);
        expect(result.applied).toHaveLength(5);
        expect(result.isLimited).toBe(false);
    });

    it("stops at the request limit and says which chats were never sent", async () => {
        const { client, mutation } = fakeClient(async () => {
            throw Object.assign(new Error("rate"), { code: "TOO_MANY_REQUESTS" });
        });

        const result = await fileThreads(client, ids(60), "c1");

        expect(mutation).toHaveBeenCalledTimes(1);
        expect(result.isLimited).toBe(true);
        expect(result.failed).toHaveLength(MAX_CHATS_PER_CALL);
        expect(result.unsent).toHaveLength(35);
    });
});

describe("the collection writes", () => {
    it("tells every write to fail at once when offline instead of queueing it", async () => {
        const { client, mutation } = fakeClient(async () => {
            return { applied: [], archived: [], batchAt: 1, collectionId: "c1", refused: [], restored: [], skipped: [], snoozed: [], withoutPullRequest: 0 };
        });

        await fileThreads(client, ["a"], "c1");
        await createCollection(client, { color: "blue", name: "Release" });
        await updateCollection(client, "c1", { pinned: true });
        await deleteCollection(client, "c1");
        await snoozeAll(client, "c1", 10, 5);
        await archiveAll(client, "c1");
        await restoreAll(client, "c1", 1);

        expect(mutation).toHaveBeenCalledTimes(7);

        for (const call of mutation.mock.calls) {
            expect(call[2]).toStrictEqual({ onlineOnly: true });
        }
    });

    it("sends the snooze stamp and the batch stamp it was given", async () => {
        const { client, mutation } = fakeClient(async () => {
            return { restored: [], snoozed: [], withoutPullRequest: 0 };
        });

        await snoozeAll(client, "c1", 10, 5);
        await restoreAll(client, "c1", 77);

        expect(mutation.mock.calls[0]?.[1]).toEqual({ chosenAt: 5, collectionId: "c1", until: 10 });
        expect(mutation.mock.calls[1]?.[1]).toEqual({ batchAt: 77, collectionId: "c1" });
    });
});
