// @vitest-environment jsdom

/**
 * Whether the phone shows the agent sign-in screen: the build's switch, or the server's answer for the signed-in account, and nothing else. A failed read,
 * a signed-out or tokenless phone and another account's earlier answer all read as off.
 */
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSignInRelay } from "./use-sign-in-relay";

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

const Probe = () => {
    const { isChecking, isOn } = useSignInRelay();

    return createElement("p", null, `${isChecking ? "checking" : "known"}:${isOn ? "on" : "off"}`);
};

describe(useSignInRelay, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const shown = () => mounted.container.textContent;
    const render = async () => {
        act(() => {
            mounted.root.render(createElement(Probe));
        });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        vi.stubEnv("EXPO_PUBLIC_AGENT_SIGN_IN_RELAY", "");
        harness.action = vi.fn(async () => {
            return { agentSignInRelay: true, connectorSignInCard: false };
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
        vi.unstubAllEnvs();
    });

    it("is on while the build says true, and asks the server nothing", async () => {
        vi.stubEnv("EXPO_PUBLIC_AGENT_SIGN_IN_RELAY", "true");
        await render();

        expect(shown()).toBe("known:on");
        expect(harness.action).not.toHaveBeenCalled();
    });

    it("is on when the server says the rollout is on for the account, and off when it says off", async () => {
        await render();

        expect(shown()).toBe("known:on");
        expect(harness.action).toHaveBeenCalledTimes(1);

        harness.action = vi.fn(async () => {
            return { agentSignInRelay: false, connectorSignInCard: false };
        });
        act(() => {
            mounted.root.unmount();
        });
        mounted.root = createRoot(mounted.container);
        await render();

        expect(shown()).toBe("known:off");
    });

    it("waits while the answer is out, then is off when the read fails", async () => {
        const pending = Promise.withResolvers<never>();

        harness.action = vi.fn(async () => await pending.promise);
        await render();

        expect(shown()).toBe("checking:off");

        await act(async () => {
            pending.reject(new Error("offline"));
            await Promise.resolve();
        });

        expect(shown()).toBe("known:off");
    });

    it("asks nothing while signed out or without a token", async () => {
        harness.session = { hasToken: false, status: "signed-in", user: { id: "alice" } };
        await render();

        expect(shown()).toBe("known:off");

        harness.session = { hasToken: true, status: "signed-out", user: null };
        await render();

        expect(shown()).toBe("known:off");
        expect(harness.action).not.toHaveBeenCalled();
    });

    it("never carries one account's answer over to another: it asks again and waits", async () => {
        await render();

        expect(shown()).toBe("known:on");

        harness.action = vi.fn(async () => await new Promise(() => {}));
        harness.session = { hasToken: true, status: "signed-in", user: { id: "bob" } };
        await render();

        expect(shown()).toBe("checking:off");
        expect(harness.action).toHaveBeenCalledTimes(1);
    });

    it("asks again when the connection returns, and a read that then fails keeps the account's earlier answer", async () => {
        await render();

        expect(shown()).toBe("known:on");

        harness.action = vi.fn(async () => {
            throw new Error("offline");
        });
        harness.offline.refreshTick = 1;
        await render();

        expect(harness.action).toHaveBeenCalledTimes(1);
        expect(shown()).toBe("known:on");
    });

    it("waits while the sign-in is still loading, not saying it is unavailable", async () => {
        harness.session = { hasToken: false, status: "loading", user: null };
        await render();

        expect(shown()).toBe("checking:off");
    });
});
