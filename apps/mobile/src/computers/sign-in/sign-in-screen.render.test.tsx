// @vitest-environment jsdom

/**
 * The screen that signs a coding agent in on a computer: nothing is read while the build's switch is off, the owner's agents show their state, a
 * waiting sign-in shows the page's host and the agent's own words whole, and a method only the computer can finish says so.
 */
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SignInScreen } from "./sign-in-screen";
import { signInText } from "./text";

const harness = vi.hoisted(() => {
    return { auth: null as unknown, computers: [] as unknown[], opened: [] as string[], queries: 0, shared: [] as unknown[] };
});

const stable = vi.hoisted(() => {
    return {
        client: {
            mutation: undefined as unknown,
            query: async (_ref: unknown, args: { deviceId?: string }) => {
                harness.queries += 1;

                return args.deviceId === undefined ? harness.computers : harness.auth;
            },
        },
        offline: { refreshTick: 0, reportRead: vi.fn() },
        session: { hasToken: true, status: "signed-in" },
        writeControl: { disabled: false, reason: undefined as string | undefined },
    };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AppState: {
        addEventListener: () => {
            return { remove: () => {} };
        },
        currentState: "active",
    },
    Linking: {
        openURL: async (url: string) => {
            harness.opened.push(url);
        },
    },
    Pressable: ({ accessibilityLabel, children, disabled, onPress }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
                {children}
            </button>
    ),
    ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Share: {
        share: async (content: unknown) => {
            harness.shared.push(content);
        },
    },
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator
vi.mock(import("expo-router"), () => ({ Stack: { Screen: () => null } } as never));

// eslint-disable-next-line no-restricted-syntax -- the signed-in session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => stable.session } as never));

// eslint-disable-next-line no-restricted-syntax -- the client opens a socket on import
vi.mock(import("@/lib/lunora"), () => ({ getClient: () => stable.client } as never));

// eslint-disable-next-line no-restricted-syntax -- the offline state comes from the app's provider, absent here
vi.mock(import("@/offline/offline-context"), () => ({ useOffline: () => stable.offline, useWriteControl: () => stable.writeControl } as never));

const text = signInText("en");
const METHODS = [
    { id: "device", kind: "agent", name: "Device code", remote: true },
    { id: "login", kind: "terminal", name: "Login command", remote: false },
];
const computer = (over: { lastSeenAt?: number; transport?: string; viaDeviceId?: string } = {}) => {
    return { _id: "d1", acpOffers: [{ agentKey: "a1", agentLabel: "Helper", folderId: "f", folderLabel: "app" }], lastSeenAt: Date.now(), name: "Studio Mac", updateRequired: false, ...over };
};
const auth = (over: { agents?: unknown[]; attempts?: unknown[]; remoteAllowed?: boolean; updateRequired?: boolean } = {}) => {
    return {
        agents: [{ agentKey: "a1", agentLabel: "Helper", canSignOut: true, checkedAt: 1, methods: METHODS, state: "signed_out" }],
        attempts: [],
        remoteAllowed: true,
        updateRequired: false,
        ...over,
    };
};
const waiting = (over: { link?: string; message?: string; state?: string } = {}) => {
    return { agentKey: "a1", attemptId: "t1", deadline: Date.now() + 60_000, methodName: "Device code", revision: 1, state: "waiting", ...over };
};

describe(SignInScreen, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const mutation = vi.fn<(...args: unknown[]) => Promise<{ callId: string }>>();
    const content = () => mounted.container.textContent ?? "";
    const button = (label: string) => [...mounted.container.querySelectorAll("button")].find((entry) => entry.textContent === label);
    const open = async (isEnabled = true, isChecking = false) => {
        act(() => {
            mounted.root.render(createElement(SignInScreen, { isChecking, isEnabled }));
        });
        await act(async () => {
            await Promise.resolve();
            await Promise.resolve();
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        harness.auth = auth();
        harness.computers = [computer()];
        harness.opened = [];
        harness.queries = 0;
        harness.shared = [];
        mutation.mockReset().mockResolvedValue({ callId: "c1" });
        stable.client.mutation = mutation;
        stable.writeControl = { disabled: false, reason: undefined };
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("reads nothing and offers no button while the switch is off", async () => {
        await open(false);

        expect(content()).toContain(text.notAvailable);
        expect(harness.queries).toBe(0);
        expect(mounted.container.querySelectorAll("button")).toHaveLength(0);
    });

    it("says it is loading, not that the screen is unavailable, while the switch's answer is still out", async () => {
        await open(false, true);

        expect(content()).toContain(text.loading);
        expect(content()).not.toContain(text.notAvailable);
        expect(harness.queries).toBe(0);
    });

    it("shows an agent's state with Check and the method the computer lets another device start, online only and once", async () => {
        await open();

        expect(content()).toContain("Helper: Signed out");
        expect(button(text.check)).toBeDefined();

        await act(async () => {
            button("Sign in with Device code")?.click();
            button("Sign in with Device code")?.click();
            await Promise.resolve();
        });

        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { agentKey: "a1", deviceId: "d1", methodId: "device" }, { onlineOnly: true });
    });

    it("says a terminal login is finished on the computer", async () => {
        await open();

        expect(content()).toContain("Other ways to sign in are finished in the Neore app on Studio Mac.");
    });

    it("offers no sign-in button when the only method is a terminal login", async () => {
        harness.auth = auth({ agents: [{ agentKey: "a1", agentLabel: "Helper", canSignOut: true, checkedAt: 1, methods: [METHODS[1]], state: "signed_out" }] });
        await open();

        expect(button(text.check)).toBeDefined();
        expect(content()).not.toContain("Sign in with");
        expect(content()).toContain("Other ways to sign in are finished in the Neore app on Studio Mac.");
    });

    it("shows a waiting sign-in's host, the agent's words whole, and opens only the checked https address", async () => {
        harness.auth = auth({ attempts: [waiting({ link: "https://login.example.com/device?c=1", message: "Enter code ABCD-1234 on the page" })] });
        await open();

        expect(content()).toContain("It opens login.example.com.");
        expect(content()).toContain("Enter code ABCD-1234 on the page");
        expect(button(text.check)).toBeUndefined();

        await act(async () => {
            mounted.container.querySelector<HTMLButtonElement>('button[aria-label$="https://login.example.com/device?c=1"]')?.click();
            button(text.copy)?.click();
            await Promise.resolve();
        });

        expect(harness.opened).toStrictEqual(["https://login.example.com/device?c=1"]);
        expect(harness.shared).toStrictEqual([{ message: "Enter code ABCD-1234 on the page" }]);
    });

    it("shows no link that is not a plain https address", async () => {
        // eslint-disable-next-line unicorn/prefer-https -- the plain-http address is the case under test
        harness.auth = auth({ attempts: [waiting({ link: "http://login.example.com", message: "words" })] });
        await open();

        expect(content()).toContain(text.waitingForLink);
        expect(content()).toContain("words");
        expect(mounted.container.querySelector('button[aria-label^="Open the sign-in page"]')).toBeNull();
    });

    it.each([
        ["the computer's own switch is off", { remoteAllowed: false }, "turn on"],
        ["the app there is old", { updateRequired: true }, "Update the Neore app on Studio Mac"],
    ])("gives the one line of why nothing starts when %s", async (_case, over, words) => {
        harness.auth = auth(over);
        await open();

        expect(content()).toContain(words);
        expect(button(text.check)).toBeUndefined();
    });

    it("keeps every button off for an offline computer", async () => {
        harness.computers = [computer({ lastSeenAt: 1 })];
        await open();

        const buttons = [...mounted.container.querySelectorAll("button")];

        expect(content()).toContain(`(${text.offline})`);
        expect(buttons).toHaveLength(2);
        expect(buttons.every((entry) => entry.disabled)).toBe(true);
    });

    it("keeps every button off while the phone is offline, and says why", async () => {
        stable.writeControl = { disabled: true, reason: "Unavailable offline. Reconnect to send." };
        await open();

        expect(content()).toContain("Unavailable offline");
        expect([...mounted.container.querySelectorAll("button")].every((entry) => entry.disabled)).toBe(true);
    });

    it("tells the offline provider a read answered, which is what turns the write buttons on after a reconnect", async () => {
        await open();

        expect(stable.offline.reportRead).toHaveBeenCalledWith("succeeded");
    });

    it("offers Cancel once the sign-in waits, not while it is starting (the backend refuses it then)", async () => {
        harness.auth = auth({ attempts: [waiting({ state: "starting" })] });
        await open();

        expect(content()).toContain(text.starting);
        expect(button(text.cancel)).toBeUndefined();
    });

    it("words a refused call in the phone's language", async () => {
        mutation.mockRejectedValueOnce(Object.assign(new Error("refused"), { data: { code: "SIGN_IN_OFF" } }));
        await open();
        await act(async () => {
            button(text.check)?.click();
            await Promise.resolve();
        });

        expect(content()).toContain(text.refusal.SIGN_IN_OFF);
    });

    it.each([
        ["a server reached over SSH", { transport: "ssh" }],
        ["a server that belongs to a desktop", { viaDeviceId: "d0" }],
    ])("lists no computer that is %s", async (_case, over) => {
        harness.computers = [computer(over)];
        await open();

        expect(content()).toContain(text.noComputer);
    });
});
