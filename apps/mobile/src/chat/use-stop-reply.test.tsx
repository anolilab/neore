// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import type { StopClient } from "./stop-reply";
import type { StopReplyState } from "./use-stop-reply";
import { useStopReply } from "./use-stop-reply";

describe(useStopReply, () => {
    it("follows the chat's live reply, stops it once, and never carries it to another chat", async () => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

        const listeners = new Map<string, (stream: unknown) => void>();
        const { promise: answered, resolve: answer } = Promise.withResolvers<unknown>();
        const mutation = vi.fn(async () => await answered);
        const client = {
            mutation,
            subscribe: (_query: unknown, args: { threadId: string }, onData: (stream: unknown) => void) => {
                listeners.set(args.threadId, onData);

                return () => listeners.delete(args.threadId);
            },
        } as unknown as StopClient;
        const seen: { state?: StopReplyState } = {};
        const keep = (state: StopReplyState) => {
            seen.state = state;
        };
        const Probe = ({ threadId }: { threadId: string }) => {
            keep(useStopReply({ announce: () => {}, getClient: () => client, threadId }));

            return null;
        };
        const root = createRoot(document.createElement("div"));

        act(() => root.render(<Probe threadId="a" />));

        expect(seen.state?.isRunning).toBe(false);

        act(() => listeners.get("a")?.({ streamId: "s1" }));

        expect(seen.state?.isRunning).toBe(true);

        let pressed: Promise<unknown> = Promise.resolve();

        act(() => {
            pressed = Promise.all([seen.state?.stop(), seen.state?.stop()]);
        });

        expect(mutation).toHaveBeenCalledOnce();
        expect(seen.state?.isStopping).toBe(true);

        act(() => listeners.get("a")?.(null));
        await act(async () => {
            answer({ status: "stopped", stopped: true });
            await pressed;
        });

        expect(seen.state).toMatchObject({ endedCount: 1, isRunning: false, isStopping: false, notice: undefined });

        act(() => listeners.get("a")?.({ streamId: "s2" }));
        const { promise: held } = Promise.withResolvers<unknown>();

        mutation.mockImplementationOnce(async () => await held);
        act(() => {
            pressed = Promise.resolve(seen.state?.stop());
        });

        expect(seen.state?.isStopping).toBe(true);

        act(() => root.render(<Probe threadId="b" />));

        // The Stop still out is chat "a"'s alone.
        expect(seen.state?.isStopping).toBe(false);
        expect(seen.state?.isRunning).toBe(false);
        expect(listeners.keys().toArray()).toStrictEqual(["b"]);

        act(() => root.unmount());
    });
});
