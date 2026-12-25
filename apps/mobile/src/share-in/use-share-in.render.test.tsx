// @vitest-environment jsdom

/** Renders `useShareIn` in a probe with expo-sharing, the router and the session answered by the test. */
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { canClaimLaunchReopen } from "@/chat/launch-reopen";
import { drainMicrotasks } from "@/lib/drain-microtasks";

import { incomingShares } from "./share-store";
import { useShareIn } from "./use-share-in";

const harness = vi.hoisted(() => {
    return {
        alerts: [] as string[],
        discarded: [] as string[],
        /** What the system holds for the app until it is cleared. */
        held: [] as { mimeType?: string; shareType: string; value: string }[],
        opened: [] as string[],
        platform: "ios",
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
    // Android's own reading of the files: one it cannot read fails them all.
    getResolvedSharedPayloadsAsync: async () => {
        throw new Error("Permission denied");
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
            alert: (_title: string, message: string) => {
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
        Platform: {
            get OS() {
                return harness.platform;
            },
        },
    } as never;
});

// A shared file named `gone…` could not be copied; any other keeps its address.
// eslint-disable-next-line no-restricted-syntax -- native file system
vi.mock(import("./kept-files"), () => ({
    deleteLeftoverFiles: () => {},
    discardFile: (uri: string) => {
        harness.discarded.push(uri);
    },
    keepFile: async (file: { name: string }) => {
        if (file.name.startsWith("gone")) {
            return undefined;
        }

        return { ...file, size: 10 };
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- native image module
vi.mock(import("./prepare-photo"), () => ({ preparePhoto: async (file: unknown) => file } as never));

const Probe = () => {
    useShareIn();

    return null;
};

describe(useShareIn, () => {
    let root: Root;

    const show = async (session: { status: string; user?: { id: string } }, segments: string[] = []) => {
        harness.session = session;
        harness.segments = segments;
        await act(async () => {
            root.render(createElement(Probe));
            await drainMicrotasks();
        });
    };
    const toFront = async () => {
        await act(async () => {
            harness.toFront?.();
            await drainMicrotasks();
        });
    };
    const texts = () => harness.opened.map((path) => incomingShares.read(path.replace("/chat/new?share=", ""))?.text);

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.alerts = [];
        harness.discarded = [];
        harness.platform = "ios";
        harness.opened = [];
        root = createRoot(document.createElement("div"));
    });

    afterEach(() => {
        act(() => {
            root.unmount();
        });
    });

    it("holds a launch's share until sign-in has left its screen, opens it once, and leaves the last chat closed", async () => {
        harness.held = [{ shareType: "text", value: "from another app" }];
        await show({ status: "loading" });
        await show({ status: "signed-out" }, ["sign-in"]);
        await show({ status: "signed-in", user: { id: "ada" } }, ["sign-in"]);

        expect(harness.opened).toStrictEqual([]);

        await show({ status: "signed-in", user: { id: "ada" } });
        await toFront();

        expect(texts()).toStrictEqual(["from another app"]);
        expect(canClaimLaunchReopen()).toBe(false);
    });

    it("leaves a launch's share for the account it finds, so the next person never gets it", async () => {
        harness.held = [{ shareType: "text", value: "ada's" }];
        await show({ status: "loading" });

        // The share is taken only once it is known who is signed in, and then it is hers.
        expect(harness.held).toHaveLength(1);

        await show({ status: "signed-in", user: { id: "ada" } }, ["sign-in"]);
        await show({ status: "signed-out" }, ["sign-in"]);
        await show({ status: "signed-in", user: { id: "bob" } });

        expect(harness.opened).toStrictEqual([]);
    });

    it("opens two shares in a row in a chat each", async () => {
        await show({ status: "signed-in", user: { id: "ada" } });
        harness.held = [{ shareType: "text", value: "one" }];
        await toFront();
        harness.held = [{ shareType: "text", value: "one" }];
        await toFront();

        expect(new Set(harness.opened).size).toBe(2);
        expect(texts()).toStrictEqual(["one", "one"]);
    });

    it("opens a share's files with its text, and names each one it cannot take with the reason", async () => {
        harness.held = [
            { mimeType: "application/pdf", shareType: "file", value: "file:///g/My%20report.pdf" },
            { mimeType: "video/quicktime", shareType: "video", value: "file:///g/clip.mov" },
            { mimeType: "image/png", shareType: "image", value: "file:///g/gone.png" },
            { shareType: "text", value: "Summarise this" },
        ];
        await show({ status: "signed-in", user: { id: "ada" } });

        const [path = ""] = harness.opened;

        expect(incomingShares.read(path.replace("/chat/new?share=", ""))).toMatchObject({
            files: [{ name: "My report.pdf", type: "application/pdf" }],
            text: "Summarise this",
        });
        expect(harness.alerts).toStrictEqual(["clip.mov: this type of file cannot be sent.\ngone.png: the file could not be read."]);
        expect(harness.discarded).toStrictEqual(["file:///g/clip.mov"]);
    });

    it("keeps the text of an Android share whose files cannot be read, and names each file", async () => {
        harness.platform = "android";
        harness.held = [{ shareType: "text", value: "Look at these" }, { mimeType: "image/png", shareType: "image", value: "content://photos/gone-1" }];
        await show({ status: "signed-in", user: { id: "ada" } });

        expect(texts()).toStrictEqual(["Look at these"]);
        expect(harness.alerts).toStrictEqual(["gone-1: the file could not be read."]);
    });

    it("opens no chat for a share with nothing it can take", async () => {
        harness.held = [{ mimeType: "application/zip", shareType: "file", value: "file:///g/a.zip" }];
        await show({ status: "signed-in", user: { id: "ada" } });

        expect(harness.alerts).toHaveLength(1);
        expect(harness.opened).toStrictEqual([]);
    });
});
