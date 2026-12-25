import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Priority } from "./queue";
import { AGING_MS, MAX_WAITING, ServerQueue, WAIT_BOUND_MS } from "./queue";
import { QueueFullError } from "./refusals";

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

/** Enters the line under a name; the names appear in `entered` in the order they got in. */
const line = (queue: ServerQueue) => {
    const entered: string[] = [];
    const enter = async (name: string, priority: Priority) => {
        const leave = await queue.enter({ priority });

        entered.push(name);

        return leave;
    };

    return { enter, entered };
};

describe(ServerQueue, () => {
    it("lets a person's chat in before agents and background jobs that came first", async () => {
        const queue = new ServerQueue(1);
        const { enter, entered } = line(queue);
        const first = await enter("first", "background");
        const title = enter("title", "background");
        const agent = enter("agent", "agent");
        const chat = enter("chat", "chat");

        first();

        const leaveChat = await chat;

        leaveChat();

        const leaveAgent = await agent;

        leaveAgent();
        await title;

        expect(entered).toStrictEqual(["first", "chat", "agent", "title"]);
    });

    it("moves a request up one rank for each stretch it waited, so background work is not starved", async () => {
        const queue = new ServerQueue(1);
        const { enter, entered } = line(queue);
        const leave = await enter("first", "chat");

        const title = enter("title", "background");

        await vi.advanceTimersByTimeAsync(AGING_MS * 2);

        const chat = enter("chat", "chat");

        leave();
        await title;

        expect(entered).toStrictEqual(["first", "title"]);

        const leaveTitle = await title;

        leaveTitle();
        await chat;
    });

    it("tells a waiting request its place as the line changes", async () => {
        const queue = new ServerQueue(1);
        const leave = await queue.enter({ priority: "chat" });
        const places: number[] = [];

        const waiting = [
            queue.enter({ priority: "chat" }),
            queue.enter({
                onPosition: (position) => {
                    places.push(position);
                },
                priority: "agent",
            }),
            queue.enter({ priority: "chat" }),
        ];

        leave();
        await waiting[0];

        expect(places).toStrictEqual([2, 3, 2]);
    });

    it("gives the place of a request that is given up to the next one", async () => {
        const queue = new ServerQueue(1);
        const leave = await queue.enter({ priority: "chat" });
        const stopped = new AbortController();
        const gone = queue.enter({ priority: "chat", signal: stopped.signal });
        const next = queue.enter({ priority: "chat" });

        stopped.abort();
        await expect(gone).rejects.toThrow("aborted");
        leave();
        leave();
        await expect(next).resolves.toBeTypeOf("function");
        expect(queue.active).toBe(1);
    });

    it("refuses the 65th waiting request, and ends a wait at its bound", async () => {
        const queue = new ServerQueue(1);

        await queue.enter({ priority: "chat" });

        const ends = Promise.allSettled(Array.from({ length: MAX_WAITING }, async () => await queue.enter({ priority: "chat" })));

        await expect(queue.enter({ priority: "chat" })).rejects.toBeInstanceOf(QueueFullError);
        await vi.advanceTimersByTimeAsync(WAIT_BOUND_MS);

        const settled = await ends;
        const reasons = new Set(settled.map((end) => (end.status === "rejected" ? (end.reason as Error).name : end.status)));

        expect(reasons).toStrictEqual(new Set(["WaitExpiredError"]));
        expect(queue.waiting).toBe(0);
    });

    it("lets waiting requests in when the limit is raised", async () => {
        const queue = new ServerQueue(1);

        await queue.enter({ priority: "chat" });

        const second = queue.enter({ priority: "chat" });

        queue.setLimit(2);
        await expect(second).resolves.toBeTypeOf("function");
    });
});
