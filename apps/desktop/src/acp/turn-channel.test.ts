import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostEvent, PostResult } from "./host-events";
import type { ChannelHost } from "./turn-channel";
import { TurnChannel } from "./turn-channel";

afterEach(() => {
    vi.useRealTimers();
});

/** A host whose posts are recorded, and which accepts every event. */
const recordingHost = () => {
    const posts: HostEvent[][] = [];
    const host: ChannelHost = {
        endedByBackend: () => {},
        finished: () => {},
        log: () => {},
        now: () => 1_000_000,
        random: () => 0.5,
        send: async (_channel, _firstSeq, events): Promise<PostResult> => {
            posts.push(events);

            return { ended: false, kind: "ok", next: 0 };
        },
        threadOf: () => "thread-1",
    };

    return { host, posts };
};

describe("a turn's plan updates waiting to be posted", () => {
    it("holds one plan per wait, the latest, after the text sent before it", async () => {
        vi.useFakeTimers();
        const { host, posts } = recordingHost();
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        channel.enqueue({ entries: [{ content: "first", priority: "medium", status: "pending" }], kind: "plan" } as HostEvent);
        channel.enqueue({ kind: "text", text: "between" });
        channel.enqueue({ entries: [{ content: "second", priority: "medium", status: "pending" }], kind: "plan" } as HostEvent);
        channel.enqueue({ entries: [{ content: "third", priority: "medium", status: "pending" }], kind: "plan" } as HostEvent);

        await vi.advanceTimersByTimeAsync(10_000);
        channel.stop();

        const posted = posts.flat();
        const plans = posted.filter((event) => event.kind === "plan");

        expect(plans).toHaveLength(1);
        expect(JSON.stringify(plans[0])).toContain("third");
        expect(posted.map((event) => event.kind)).toEqual(["text", "plan"]);
    });
});

describe("a call's output and its status waiting to be posted", () => {
    it("never posts a call's final output before the status that finished it, when a batch ends between them", async () => {
        vi.useFakeTimers();
        const { host: recorded, posts } = recordingHost();
        let release = (): void => {};
        let holdFirst = true;
        const host: ChannelHost = {
            ...recorded,
            // The first batch is held in flight, so everything below queues behind it: the batch that carries the rest ends there.
            send: async (channel, firstSeq, events) => {
                if (holdFirst) {
                    holdFirst = false;
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
                    await new Promise<void>((resolve) => {
                        release = resolve;
                    });
                }

                return await recorded.send(channel, firstSeq, events);
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        channel.enqueue({ id: "c1", kind: "tool", status: "in_progress", title: "build", toolKind: "execute" });
        await vi.advanceTimersByTimeAsync(10);

        channel.enqueue({ id: "c1", kind: "tool_output", output: "building" });
        channel.enqueue({ id: "c1", kind: "tool", status: "completed", title: "build", toolKind: "execute" });
        channel.enqueue({ exit: { code: 0 }, id: "c1", kind: "tool_output", output: "done" });

        release();
        await vi.advanceTimersByTimeAsync(10_000);
        channel.stop();

        const posted = posts.flat();
        const finished = posted.findIndex((event) => event.kind === "tool" && event.status === "completed");
        const finalOutput = posted.findIndex((event) => event.kind === "tool_output" && event.output === "done");

        expect(finished).toBeGreaterThan(-1);
        expect(finalOutput).toBeGreaterThan(finished);
    });
});

describe("a turn whose events were dropped while the backend was out of reach", () => {
    it.each([
        ["says so on its end", 40, true],
        ["says nothing when none was", 1, undefined],
    ] as const)("%s", async (_name, count, dropped) => {
        vi.useFakeTimers();
        const { host, posts } = recordingHost();
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        // Nothing is posted between these: past the cap on waiting output, later events are not taken.
        for (let index = 0; index < count; index += 1) {
            channel.enqueue({ id: `c${String(index)}`, kind: "tool", status: "completed", title: "x".repeat(500_000), toolKind: "edit" });
        }

        channel.end("finished");
        await vi.advanceTimersByTimeAsync(600_000);
        channel.stop();

        expect(posts.flat().find((event) => event.kind === "turn_end")).toHaveProperty("kind", "turn_end");
        expect((posts.flat().find((event) => event.kind === "turn_end") as { dropped?: boolean }).dropped).toBe(dropped);
    });
});

describe("when the backend has recorded a turn's start", () => {
    it("is told only once the post that carries `turn_start` is acknowledged", async () => {
        vi.useFakeTimers();
        const { host: recorded } = recordingHost();
        let acknowledge = (): void => {};
        const host: ChannelHost = {
            ...recorded,
            send: async (channel, firstSeq, events) => {
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this package's TypeScript lib
                await new Promise<void>((resolve) => {
                    acknowledge = resolve;
                });

                return await recorded.send(channel, firstSeq, events);
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);
        let told = false;
        const waiting = (async (): Promise<void> => {
            await channel.whenStartPosted();
            told = true;
        })();

        channel.enqueue({ kind: "turn_start", text: "hello" });

        await vi.advanceTimersByTimeAsync(1000);
        expect(told).toBe(false);

        acknowledge();
        await waiting;
        expect(told).toBe(true);
        channel.stop();
    });

    it("stays open through failed posts, and is told when the channel is given up on", async () => {
        vi.useFakeTimers();
        const { host: recorded } = recordingHost();
        const host: ChannelHost = {
            ...recorded,
            send: async (): Promise<PostResult> => {
                return { kind: "retry" };
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);
        let told = false;
        const waiting = (async (): Promise<void> => {
            await channel.whenStartPosted();
            told = true;
        })();

        channel.enqueue({ kind: "turn_start", text: "hello" });

        await vi.advanceTimersByTimeAsync(60_000);
        expect(told).toBe(false);

        channel.stop();
        await waiting;
        expect(told).toBe(true);
    });

    it("is told when the backend refuses the turn's output, since the start will never be recorded", async () => {
        vi.useFakeTimers();
        const { host: recorded } = recordingHost();
        const host: ChannelHost = {
            ...recorded,
            send: async (): Promise<PostResult> => {
                return { kind: "refused" };
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);
        const waiting = channel.whenStartPosted();

        channel.enqueue({ kind: "turn_start", text: "hello" });
        await vi.advanceTimersByTimeAsync(1000);
        await expect(waiting).resolves.toBeUndefined();
    });
});

describe("a turn's file checkpoints waiting to be posted", () => {
    const state = (kind: "after" | "before"): HostEvent => {
        return { fileCount: 3, id: `ckpt_${"a".repeat(40)}`, kind: "checkpoint", state: kind, status: "recorded" };
    };

    it("posts each checkpoint apart from the turn's output, in order, with the turn's end after the after state", async () => {
        vi.useFakeTimers();
        const { host, posts } = recordingHost();
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        channel.enqueue({ kind: "turn_start", text: "fix it" });
        channel.enqueue(state("before"));
        channel.enqueue({ kind: "text", text: "done" });
        channel.enqueue({ kind: "text", text: " it" });
        channel.enqueue(state("after"));
        channel.end("finished");

        await vi.advanceTimersByTimeAsync(10_000);
        channel.stop();

        expect(posts.map((post) => post.map((event) => (event.kind === "checkpoint" ? `checkpoint:${event.state}` : event.kind)))).toEqual([
            ["turn_start"],
            ["checkpoint:before"],
            ["text"],
            ["checkpoint:after"],
            ["turn_end"],
        ]);
    });

    it("keeps the turn going when the backend refuses a post that holds only a checkpoint, and queues no more of them", async () => {
        vi.useFakeTimers();
        const { host: recorded, posts } = recordingHost();
        const logs: string[] = [];
        const host: ChannelHost = {
            ...recorded,
            log: (message) => {
                logs.push(message);
            },
            // A receiver that predates the event refuses the whole post that carries one.
            send: async (channel, firstSeq, events): Promise<PostResult> => {
                if (events.some((event) => event.kind === "checkpoint")) {
                    posts.push(events);

                    return { kind: "refused" };
                }

                return await recorded.send(channel, firstSeq, events);
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        channel.enqueue({ kind: "turn_start", text: "fix it" });
        channel.enqueue(state("before"));
        channel.enqueue({ kind: "text", text: "the reply" });
        await vi.advanceTimersByTimeAsync(1000);

        expect(channel.enqueue(state("after"))).toBe(false);

        channel.end("finished");
        await vi.advanceTimersByTimeAsync(10_000);
        channel.stop();

        const delivered = posts.filter((post) => post.every((event) => event.kind !== "checkpoint")).flat();

        expect(delivered.map((event) => event.kind)).toEqual(["turn_start", "text", "turn_end"]);
        expect(logs.some((line) => line.includes("file checkpoint"))).toBe(true);
    });

    it("keeps the turn going when the backend refuses a post that holds only a question's event, posts those apart and in order, and queues no more", async () => {
        vi.useFakeTimers();
        const { host: recorded, posts } = recordingHost();
        const logs: string[] = [];
        const host: ChannelHost = {
            ...recorded,
            log: (message) => {
                logs.push(message);
            },
            // A receiver that does not know the events refuses the whole post that carries one.
            send: async (channel, firstSeq, events): Promise<PostResult> => {
                if (events.some((event) => event.kind === "question_request")) {
                    posts.push(events);

                    return { kind: "refused" };
                }

                return await recorded.send(channel, firstSeq, events);
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);
        const request: HostEvent = { fields: [{ id: "f0", kind: "boolean", label: "Ok?", required: false }], kind: "question_request", message: "m", requestId: "q" };

        channel.enqueue({ kind: "turn_start", text: "go" });
        channel.enqueue({ kind: "text", text: "before" });
        channel.enqueue(request);
        channel.enqueue({ kind: "text", text: "after" });
        await vi.advanceTimersByTimeAsync(1000);

        expect(channel.enqueue({ kind: "question_resolved", outcome: "cancelled", requestId: "q" })).toBe(false);

        channel.end("finished");
        await vi.advanceTimersByTimeAsync(10_000);
        channel.stop();

        // The request went alone, between the output before it and after it.
        expect(posts.map((post) => post.map((event) => event.kind))).toEqual([["turn_start", "text"], ["question_request"], ["text"], ["turn_end"]]);
        expect(logs.some((line) => line.includes("form question"))).toBe(true);
    });

    it("posts a question's events in the order they were queued, each alone, before the turn's end", async () => {
        vi.useFakeTimers();
        const { host, posts } = recordingHost();
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        channel.enqueue({ kind: "turn_start", text: "go" });
        channel.enqueue({ fields: [{ id: "f0", kind: "boolean", label: "Ok?", required: false }], kind: "question_request", message: "m", requestId: "q" });
        channel.enqueue({ kind: "question_resolved", outcome: "declined", requestId: "q" });
        channel.end("finished");
        await vi.advanceTimersByTimeAsync(10_000);
        channel.stop();

        expect(posts.map((post) => post.map((event) => event.kind))).toEqual([["turn_start"], ["question_request"], ["question_resolved"], ["turn_end"]]);
    });

    it("still ends the channel when the backend refuses a keepalive with nothing in it", async () => {
        vi.useFakeTimers();
        const { host: recorded } = recordingHost();
        let finished = 0;
        let answered = 0;
        const host: ChannelHost = {
            ...recorded,
            finished: () => {
                finished += 1;
            },
            // The turn's start is accepted; the empty keepalive that follows it is refused.
            send: async (): Promise<PostResult> => {
                answered += 1;

                return answered === 1 ? { ended: false, kind: "ok", next: 1 } : { kind: "refused" };
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        channel.enqueue({ kind: "turn_start", text: "fix it" });
        await vi.advanceTimersByTimeAsync(40_000);

        expect(answered).toBe(2);
        expect(finished).toBe(1);
    });

    it("still ends the channel when a post with the turn's own output is refused", async () => {
        vi.useFakeTimers();
        const { host: recorded } = recordingHost();
        let finished = 0;
        const host: ChannelHost = {
            ...recorded,
            finished: () => {
                finished += 1;
            },
            send: async () => {
                return { kind: "refused" };
            },
        };
        const channel = new TurnChannel(host, "sess-1", "turn-1", "thread-1", false);

        channel.enqueue({ kind: "text", text: "the reply" });
        await vi.advanceTimersByTimeAsync(1000);

        expect(finished).toBe(1);
    });
});
