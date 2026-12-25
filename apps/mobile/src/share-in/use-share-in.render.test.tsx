// @vitest-environment jsdom

/** Renders `useShareIn` in a probe with expo-sharing, the router and the session answered by the test. */
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canClaimLaunchReopen } from "@/chat/launch-reopen";

import { incomingShares } from "./incoming-shares";
import { useShareIn } from "./use-share-in";

const harness = vi.hoisted(() => {
    return {
        alerts: [] as string[],
        /** What the system holds for the app until it is cleared. */
        held: [] as { shareType: string; value: string }[],
        opened: [] as string[],
        segments: [] as string[],
        session: { status: "loading" } as { status: string; user?: { id: string } },
        toFront: undefined as (() => void) | undefined,
    };
});

const router = vi.hoisted(() => {
    return {
        push: (path: string) => {
            harness.opened.push(path);
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-sharing"), () => ({
    clearSharedPayloads: () => {
        harness.held = [];
    },
    getSharedPayloads: () => harness.held,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator
vi.mock(import("expo-router"), () => ({ useRouter: () => router, useSegments: () => harness.segments } as never));

// eslint-disable-next-line no-restricted-syntax -- the signed-in session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => harness.session } as never));

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => {
    const subscription = { remove: () => {} };

    return {
        AccessibilityInfo: { announceForAccessibility: () => {} },
        Alert: {
            alert: (message: string) => {
                harness.alerts.push(message);
            },
        },
        AppState: {
            addEventListener: (_event: string, listener: (state: string) => void) => {
                harness.toFront = () => listener("active");

                return subscription;
            },
        },
        Linking: { addEventListener: () => subscription },
    } as never;
});

const Probe = () => {
    useShareIn();

    return null;
};

describe(useShareIn, () => {
    let root: Root;

    const show = (session: { status: string; user?: { id: string } }, segments: string[] = []) => {
        harness.session = session;
        harness.segments = segments;
        act(() => {
            root.render(createElement(Probe));
        });
    };
    const toFront = () => {
        act(() => {
            harness.toFront?.();
        });
    };
    const texts = () => harness.opened.map((path) => incomingShares.textOf(path.replace("/chat/new?share=", "")));

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.alerts = [];
        harness.opened = [];
        root = createRoot(document.createElement("div"));
    });

    afterEach(() => {
        act(() => {
            root.unmount();
        });
    });

    it("holds a launch's share until sign-in has left its screen, opens it once, and leaves the last chat closed", () => {
        harness.held = [{ shareType: "text", value: "from another app" }];
        show({ status: "loading" });
        show({ status: "signed-out" }, ["sign-in"]);
        show({ status: "signed-in", user: { id: "ada" } }, ["sign-in"]);

        expect(harness.opened).toStrictEqual([]);

        show({ status: "signed-in", user: { id: "ada" } });
        toFront();

        expect(texts()).toStrictEqual(["from another app"]);
        expect(canClaimLaunchReopen()).toBe(false);
    });

    it("opens two shares in a row in a chat each", () => {
        show({ status: "signed-in", user: { id: "ada" } });
        harness.held = [{ shareType: "text", value: "one" }];
        toFront();
        harness.held = [{ shareType: "text", value: "one" }];
        toFront();

        expect(new Set(harness.opened).size).toBe(2);
        expect(texts()).toStrictEqual(["one", "one"]);
    });

    it("says so when nothing shared can be taken, and opens no chat", () => {
        harness.held = [{ shareType: "file", value: "file:///a.zip" }];
        show({ status: "signed-in", user: { id: "ada" } });

        expect(harness.alerts).toHaveLength(1);
        expect(harness.opened).toStrictEqual([]);
    });
});
