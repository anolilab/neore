// @vitest-environment jsdom

/**
 * Whether the phone shows the commit action: the server's answer for the flag the web reads, for the signed-in account, and nothing else. A failed read, a
 * signed-out or tokenless phone and another account's earlier answer all read as off.
 */
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useIsDirectCommitOn } from "./use-is-direct-commit-on";

const harness = vi.hoisted(() => {
    return {
        action: undefined as unknown as ReturnType<typeof vi.fn>,
        offline: { refreshTick: 0 },
        session: { hasToken: true, status: "signed-in", user: { id: "alice" } } as { hasToken: boolean; status: string; user: { id: string } | null },
    };
});

// eslint-disable-next-line no-restricted-syntax -- the signed-in session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => harness.session }) as never);

// eslint-disable-next-line no-restricted-syntax -- the offline state comes from the app's provider, absent here
vi.mock(import("@/offline/offline-context"), () => ({ useOffline: () => harness.offline }) as never);

// eslint-disable-next-line no-restricted-syntax -- the client opens a socket on import
vi.mock(
    import("@/lib/lunora"),
    () =>
        ({
            getClient: () => {
                return { action: harness.action };
            },
        }) as never,
);

const Probe = ({ isEnabled }: { isEnabled: boolean }) => createElement("p", null, useIsDirectCommitOn(isEnabled) ? "on" : "off");

describe(useIsDirectCommitOn, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const shown = () => mounted.container.textContent;
    const render = async (isEnabled = true) => {
        act(() => {
            mounted.root.render(createElement(Probe, { isEnabled }));
        });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.action = vi.fn(async () => {
            return { enabled: true };
        });
        harness.session = { hasToken: true, status: "signed-in", user: { id: "alice" } };
        harness.offline.refreshTick = 0;
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("is on when the server says the rollout is on for the account, and asks it nothing about any other flag", async () => {
        await render();

        expect(shown()).toBe("on");
        expect(harness.action).toHaveBeenCalledTimes(1);
        expect(harness.action.mock.calls[0]?.[1]).toStrictEqual({});
    });

    it("asks nothing for a chat that is not on a computer, so a cloud chat spends none of the server's limit", async () => {
        await render(false);

        expect(shown()).toBe("off");
        expect(harness.action).not.toHaveBeenCalled();
    });

    it("is off when the server says off", async () => {
        harness.action = vi.fn(async () => {
            return { enabled: false };
        });
        await render();

        expect(shown()).toBe("off");
    });

    it("is off while the answer is out, and when the first read fails", async () => {
        const pending = Promise.withResolvers<never>();

        harness.action = vi.fn(async () => await pending.promise);
        await render();

        expect(shown()).toBe("off");

        await act(async () => {
            pending.reject(new Error("offline"));
            await Promise.resolve();
        });

        expect(shown()).toBe("off");
    });

    it("keeps the account's earlier answer when a later read fails, and asks again when the connection returns", async () => {
        await render();

        harness.action = vi.fn().mockRejectedValue(new Error("offline"));
        harness.offline.refreshTick = 1;
        await render();

        expect(harness.action).toHaveBeenCalledTimes(1);
        expect(shown()).toBe("on");
    });

    it("asks nothing while signed out or without a token", async () => {
        harness.session = { hasToken: false, status: "signed-in", user: { id: "alice" } };
        await render();

        expect(shown()).toBe("off");

        harness.session = { hasToken: true, status: "signed-out", user: null };
        await render();

        expect(shown()).toBe("off");
        expect(harness.action).not.toHaveBeenCalled();
    });

    it("never takes another account's answer", async () => {
        await render();

        expect(shown()).toBe("on");

        harness.session = { hasToken: true, status: "signed-in", user: { id: "bob" } };
        harness.action = vi.fn(async () => await Promise.withResolvers<never>().promise);
        await render();

        expect(shown()).toBe("off");
    });
});
