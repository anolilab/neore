/**
 * The routing cache: an answer of "your own shard" is reused briefly, so a chat shared with the caller a moment ago is found
 * within seconds; an answer naming another owner's shard is reused for longer. Keys are distinct per test: the cache is module-wide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { threadShardFor } from "./thread-shard";

const context = { runQuery: vi.fn() };

const runnerAnswering = (answers: (string | null)[]) => {
    const runQuery = vi.fn();

    for (const answer of answers) {
        runQuery.mockResolvedValueOnce(answer);
    }

    return { runQuery } as never;
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});

afterEach(() => {
    vi.useRealTimers();
});

describe("threadShardFor", () => {
    it("asks again after 5 seconds when the answer was the caller's own shard", async () => {
        const runner = runnerAnswering([null, "owner-a"]);

        expect(await threadShardFor(context as never, "caller-a", "thread-a", runner)).toBe("caller-a");

        vi.advanceTimersByTime(4000);
        expect(await threadShardFor(context as never, "caller-a", "thread-a", runner)).toBe("caller-a");

        vi.advanceTimersByTime(1500);
        expect(await threadShardFor(context as never, "caller-a", "thread-a", runner)).toBe("owner-a");
    });

    it("keeps an answer naming the owner for 30 seconds", async () => {
        const runner = runnerAnswering(["owner-b", "owner-b2"]);

        expect(await threadShardFor(context as never, "caller-b", "thread-b", runner)).toBe("owner-b");

        vi.advanceTimersByTime(29_000);
        expect(await threadShardFor(context as never, "caller-b", "thread-b", runner)).toBe("owner-b");

        vi.advanceTimersByTime(2000);
        expect(await threadShardFor(context as never, "caller-b", "thread-b", runner)).toBe("owner-b2");
    });
});
