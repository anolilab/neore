import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

vi.mock("./use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop" };
});

const { queueIsOlderThan, refreshQueue } = await import("./refresh-queue");

const seeded = () => {
    const client = new QueryClient();

    client.setQueryData(["develop", "u", "inbox", "needsMyReview", null], { pages: [] });
    client.setQueryData(["develop", "u", "queue-facts", "mine", null], []);
    client.setQueryData(["develop", "u", "pull", { number: 1 }], {});

    return client;
};

describe("refreshQueue", () => {
    it("marks the lists and the facts as old, and nothing else", async () => {
        const client = seeded();

        await refreshQueue(client, "u");

        expect(client.getQueryState(["develop", "u", "inbox", "needsMyReview", null])?.isInvalidated).toBe(true);
        expect(client.getQueryState(["develop", "u", "queue-facts", "mine", null])?.isInvalidated).toBe(true);
        expect(client.getQueryState(["develop", "u", "pull", { number: 1 }])?.isInvalidated).toBe(false);
    });

    it("leaves another account's reads alone", async () => {
        const client = seeded();

        client.setQueryData(["develop", "v", "inbox", "mine", null], { pages: [] });
        await refreshQueue(client, "u");

        expect(client.getQueryState(["develop", "v", "inbox", "mine", null])?.isInvalidated).toBe(false);
    });
});

describe("queueIsOlderThan", () => {
    const watch = (client: QueryClient, queryKey: unknown[], enabled = true) =>
        new QueryObserver(client, { enabled, queryFn: async () => [], queryKey, staleTime: Infinity }).subscribe(() => undefined);

    it("says so once a read on the list is older than the limit", () => {
        const client = seeded();
        const key = ["develop", "u", "inbox", "needsMyReview", null];
        const { dataUpdatedAt } = client.getQueryState(key) as { dataUpdatedAt: number };
        const stop = watch(client, key);

        expect(queueIsOlderThan(client, "u", 5000, dataUpdatedAt + 1000)).toBe(false);
        expect(queueIsOlderThan(client, "u", 5000, dataUpdatedAt + 6000)).toBe(true);
        stop();
    });

    it("does not count a read that is switched off, nor one of lists that are no longer on the page", () => {
        const client = seeded();
        const key = ["develop", "u", "inbox", "needsMyReview", null];
        const { dataUpdatedAt } = client.getQueryState(key) as { dataUpdatedAt: number };
        const stop = watch(client, key);
        const stopOff = watch(client, ["develop", "u", "queue-facts", "needsMyReview", null], false);

        client.setQueryData(["develop", "u", "inbox", "mine", "other-host"], { pages: [] });

        // Another host's lists and the facts this host offers none of would be "older than" any limit.
        expect(queueIsOlderThan(client, "u", 5000, dataUpdatedAt + 1000)).toBe(false);
        stop();
        stopOff();
    });
});
