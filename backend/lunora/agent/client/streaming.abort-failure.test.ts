/**
 * An abort is written to the stream row from a listener. When that write fails, the run learns of it through the
 * stream's failure hook, as it does for a failed delta write, instead of an unhandled rejection.
 */
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { DeltaStreamer } from "./streaming";

const streamerWhoseAbortWriteFails = (onAsyncAbort: (reason: string) => Promise<void>) => {
    const controller = new AbortController();
    const runMutation = vi.fn(async () => {
        throw new Error("shard busy");
    });
    const streamer = new DeltaStreamer<unknown>(
        {} as never,
        { runMutation } as never,
        { abortSignal: controller.signal, compress: null, onAsyncAbort, throttleMs: undefined },
        { format: undefined, order: 1, stepOrder: 0, threadId: "thread-1" },
    );

    streamer.streamId = "stream-1";

    return { controller, runMutation, streamer };
};

describe("DeltaStreamer abort listener", () => {
    it("reports a failed abort write through onAsyncAbort", async () => {
        const onAsyncAbort = vi.fn(async () => undefined);
        const { controller, runMutation } = streamerWhoseAbortWriteFails(onAsyncAbort);

        controller.abort("stopped");
        await vi.waitFor(() => expect(onAsyncAbort).toHaveBeenCalledWith("shard busy"));

        expect(runMutation).toHaveBeenCalledTimes(1);
    });

    it("does not raise an unhandled rejection when the failure hook fails too", async () => {
        const onAsyncAbort = vi.fn(async () => {
            throw new Error("hook failed");
        });
        const { controller } = streamerWhoseAbortWriteFails(onAsyncAbort);

        controller.abort("stopped");
        await vi.waitFor(() => expect(onAsyncAbort).toHaveBeenCalledTimes(1));
        // The runner reports an unhandled rejection once the turn it happened in is over.
        await setImmediate();
    });
});
