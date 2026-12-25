// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { useMarkViewed } from "./use-mark-viewed";

describe(useMarkViewed, () => {
    it("marks the open chat's unread reply once, and never carries one chat's state to another", () => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

        const listeners = new Map<string, (chat: unknown) => void>();
        const mutation = vi.fn(async () => {
            return { updated: true };
        });
        const client = {
            mutation,
            subscribe: (_query: unknown, args: { threadId: string }, onData: (chat: unknown) => void) => {
                listeners.set(args.threadId, onData);

                return () => listeners.delete(args.threadId);
            },
        } as unknown as ReturnType<Parameters<typeof useMarkViewed>[0]["getClient"]>;
        const Probe = ({ isFocused = true, threadId }: { isFocused?: boolean; threadId: string }) => {
            useMarkViewed({ getClient: () => client, isAppActive: true, isFocused, isReplying: false, isSending: false, threadId });

            return null;
        };
        const root = createRoot(document.createElement("div"));

        act(() => root.render(<Probe threadId="a" />));
        act(() => listeners.get("a")?.({ lastReplyAt: 20, lastViewedAt: 10 }));

        expect(mutation).toHaveBeenCalledOnce();
        expect(mutation).toHaveBeenLastCalledWith(expect.anything(), { threadId: "a" }, { onlineOnly: true });

        act(() => root.render(<Probe threadId="b" />));

        expect(mutation).toHaveBeenCalledOnce();

        act(() => root.render(<Probe isFocused={false} threadId="b" />));
        act(() => listeners.get("b")?.({ lastReplyAt: 5 }));

        expect(mutation).toHaveBeenCalledOnce();

        act(() => root.render(<Probe threadId="b" />));

        expect(mutation).toHaveBeenCalledTimes(2);
        expect(mutation).toHaveBeenLastCalledWith(expect.anything(), { threadId: "b" }, { onlineOnly: true });
        act(() => root.unmount());
    });
});
