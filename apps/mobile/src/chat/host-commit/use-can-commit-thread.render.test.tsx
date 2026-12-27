// @vitest-environment jsdom

/** Whose chat the commit is offered for: its owner's, once it was read, and not while it is locked. */
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useCanCommitThread } from "./use-can-commit-thread";

interface Thread {
    lockedAt?: number;
    userId: string;
}

describe(useCanCommitThread, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    let push: (thread: Thread | null | undefined) => void = () => {};
    let fail: () => void = () => {};
    const stop = vi.fn<() => void>();
    const subscribe = vi.fn((_ref: unknown, _args: unknown, onValue: (thread: Thread | null | undefined) => void, options: { onError: () => void }) => {
        push = onValue;
        fail = options.onError;

        return stop;
    });
    const client = () => ({ subscribe }) as never;

    const Probe = ({ accountId, threadId }: { accountId: string | undefined; threadId: string | undefined }) => createElement("p", null, String(useCanCommitThread(client, accountId, threadId)));
    // `null` is nobody signed in.
    const render = (accountId: string | null = "u1", threadId: string | null = "t1") => {
        act(() => {
            mounted.root.render(createElement(Probe, { accountId: accountId ?? undefined, threadId: threadId ?? undefined }));
        });
    };
    const shown = () => mounted.container.textContent;

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        vi.clearAllMocks();
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("is false until the chat was read", () => {
        render();

        expect(shown()).toBe("false");
    });

    it("follows nothing and is false without a chat, such as a chat that is not on a computer", () => {
        render("u1", null);

        expect(subscribe).not.toHaveBeenCalled();
        expect(shown()).toBe("false");
    });

    it("is true for the owner's own chat", () => {
        render();
        act(() => push({ userId: "u1" }));

        expect(shown()).toBe("true");
    });

    it("is false for a chat of someone else, shared with this account", () => {
        render();
        act(() => push({ userId: "u2" }));

        expect(shown()).toBe("false");
    });

    it("is false for a locked chat, and while no account is signed in", () => {
        render();
        act(() => push({ lockedAt: 1, userId: "u1" }));

        expect(shown()).toBe("false");

        act(() => push({ userId: "u1" }));
        render(null);

        expect(shown()).toBe("false");
    });

    it("is false when the server no longer shows the chat or the read fails, and keeps the last answer through a reload gap", () => {
        render();
        act(() => push({ userId: "u1" }));
        act(() => push(undefined));

        expect(shown()).toBe("true");

        act(() => push(null));

        expect(shown()).toBe("false");

        act(() => push({ userId: "u1" }));
        act(() => fail());

        expect(shown()).toBe("false");
    });

    it("never takes another chat's answer, and stops following the chat it leaves", () => {
        render();
        act(() => push({ userId: "u1" }));
        render("u1", "t2");

        expect(shown()).toBe("false");
        expect(stop).toHaveBeenCalledTimes(1);
    });
});
