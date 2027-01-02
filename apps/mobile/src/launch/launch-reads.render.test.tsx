// @vitest-environment jsdom

/* eslint-disable no-restricted-syntax -- the provider and the lock are rendered for real; the phone's native modules and the app's services around them are stubbed at the module boundary */

/**
 * The real `AuthProvider` and `AppLockGate` over the real launch reads: what begins before the first render, what the provider takes
 * from it, and that nothing saved is built behind a lock that is still closed.
 */
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GrantUser } from "@/auth/grant";

import { APP_LOCK_KEY } from "../app-lock/lock-setting";

const ALICE: GrantUser = { email: "alice@example.com", id: "alice", image: null, name: "Alice" };
const BOB: GrantUser = { email: "bob@example.com", id: "bob", image: null, name: "Bob" };

const phone = vi.hoisted(() => {
    return {
        /** What the system's prompt answers, in order; then yes. */
        answers: [] as boolean[],
        grantReads: 0,
        /** What each read of the stored sign-in answers, in order; the last one stays. */
        grants: [] as (Error | Promise<unknown> | { user: unknown } | null)[],
        lockSetting: undefined as string | undefined,
        /** The accounts the offline copy was opened for. */
        opened: [] as string[],
    };
});

vi.mock(
    import("expo-local-authentication"),
    () =>
        ({
            authenticateAsync: async () => {
                return { success: phone.answers.shift() ?? true };
            },
            getEnrolledLevelAsync: async () => 3,
            SecurityLevel: { NONE: 0 },
        }) as never,
);
vi.mock(import("expo-screen-capture"), () => {
    const nothing = async () => {};

    return {
        allowScreenCaptureAsync: nothing,
        disableAppSwitcherProtectionAsync: nothing,
        enableAppSwitcherProtectionAsync: nothing,
        preventScreenCaptureAsync: nothing,
    } as never;
});
vi.mock(
    import("expo-secure-store"),
    () =>
        ({
            getItemAsync: async (key: string) => {
                if (key === APP_LOCK_KEY) {
                    return phone.lockSetting ?? null;
                }

                return null;
            },
            setItemAsync: async () => {},
        }) as never,
);
vi.mock(import("expo-splash-screen"), () => ({ hideAsync: async () => {} }) as never);
vi.mock(
    import("react-native-screens"),
    () => ({ FullWindowOverlay: ({ children }: { children: ReactNode }) => <div data-cover="ios">{children}</div> }) as never,
);
vi.mock(
    import("react-native"),
    () =>
        ({
            AppState: {
                addEventListener: () => {
                    return { remove: () => {} };
                },
                currentState: "active",
            },
            BackHandler: { exitApp: () => {} },
            Keyboard: { dismiss: () => {} },
            Modal: ({ children }: { children: ReactNode }) => <div data-cover="android">{children}</div>,
            Platform: { OS: "ios" },
            Pressable: ({ children, onPress }: { children: ReactNode; onPress?: () => void }) => (
                <button onClick={onPress} type="button">
                    {children}
                </button>
            ),
            Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
            View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        }) as never,
);

// The keychain: every read is counted, and answers from `phone.grants`.
vi.mock(
    import("../auth/secure-store"),
    () =>
        ({
            secureGrantStore: {
                clear: async () => {},
                get: async () => {
                    const next = phone.grants.length > 1 ? phone.grants.shift() : phone.grants[0];

                    phone.grantReads += 1;

                    if (next instanceof Error) {
                        throw next;
                    }

                    return await next;
                },
                set: async () => {},
            },
        }) as never,
);
vi.mock(
    import("../offline/database"),
    () =>
        ({
            getOfflineCache: () => {
                return {
                    bindOwner: async (userId: string) => {
                        phone.opened.push(userId);
                    },
                    clear: async () => {},
                };
            },
        }) as never,
);

// The mint never answers: the start is judged on the stored user alone.
vi.mock(import("../auth/grant"), async (importOriginal) => {
    const original = await importOriginal<typeof import("../auth/grant")>();

    return { ...original, fetchAccessToken: () => new Promise(() => {}) } as never;
});
vi.mock(
    import("../lib/config"),
    () =>
        ({
            loadConfig: () => {
                return { appUrl: "https://app.example", gatewayUrl: "https://gateway.example", lunoraUrl: "https://lunora.example" };
            },
        }) as never,
);
vi.mock(
    import("../lib/lunora"),
    () =>
        ({
            getClient: () => {
                return { setAuthToken: () => {} };
            },
        }) as never,
);

// Stores with a `clear`, which the provider empties at a sign-out.
vi.mock(import("../chat/agent-changes/phone-agent-patches"), () => ({ agentPatches: { clear: () => {} } }) as never);
vi.mock(import("../chat/agent-changes/phone-diff-comments"), () => ({ diffComments: { clear: () => {} } }) as never);
vi.mock(import("../chat/host-run/add-to-turn"), () => ({ steerWords: { clear: () => {} } }) as never);
vi.mock(import("../chat/secrets/secret-store"), () => ({ heldSecrets: { clear: () => {} } }) as never);
vi.mock(import("../computers/agent-starts"), () => ({ agentStarts: { clear: () => {} } }) as never);
vi.mock(import("../pull-requests/unsaved-text"), () => ({ unsavedText: { clear: () => {} } }) as never);
vi.mock(import("../chat/files/file-tools"), () => ({ clearChatFiles: async () => {} }) as never);
vi.mock(import("../chat/last-thread-store"), () => ({ clearLastThread: async () => {} }) as never);
vi.mock(import("../chat/send-sessions"), () => ({ sendSessions: { open: () => {}, signOut: () => {} } }) as never);
vi.mock(import("../chat/unsent-keeper"), () => ({ unsentKeeper: { signOut: () => {} } }) as never);
vi.mock(
    import("../notifications/phone-push"),
    () =>
        ({
            backendPushServer: () => {
                return {};
            },
            devicePushPlatform: "ios",
            dismissAccountNotifications: async () => {},
            pushRegistrations: {},
        }) as never,
);
vi.mock(import("../notifications/push-registration"), () => ({ releaseOnSignOut: async () => {} }) as never);
vi.mock(import("../notifications/use-phone-push"), () => ({ endPhonePushForAccount: () => {} }) as never);
vi.mock(import("../time-zone/travel-store"), () => ({ travelZone: { clear: async () => {} } }) as never);
vi.mock(import("../voice/kept-recordings"), () => ({ clearKeptRecordings: async () => {} }) as never);
vi.mock(import("../auth/sign-in"), () => ({ signInWithBrowser: async () => {} }) as never);
vi.mock(import("../auth/signed-out-grant"), () => ({ markGrantSignedOut: async () => {} }) as never);

const mounted: { container: HTMLElement; root?: Root } = { container: document.createElement("div") };

const settle = async () => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
    });
};

/** A launch of the app: its modules are made anew, `index.ts` starts the launch reads, and only then is anything drawn. */
const launch = async () => {
    vi.resetModules();

    const { launchReads } = await import("./phone-launch-reads");
    const { AuthProvider } = await import("../auth/auth-context");
    const { useAuth } = await import("../auth/auth-state");
    const { AppLockGate } = await import("../app-lock/app-lock-gate");

    launchReads.start();

    const Probe = () => {
        const { status, user } = useAuth();

        return <p>{`${status}:${user?.id ?? "nobody"}`}</p>;
    };
    const draw = () => {
        mounted.root?.render(
            <AuthProvider>
                <AppLockGate>
                    <Probe />
                </AppLockGate>
            </AuthProvider>,
        );
    };

    return { draw, launchReads };
};

const content = (): string => mounted.container.textContent ?? "";

describe("the launch reads, under the real provider and lock", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        phone.grants = [{ user: ALICE }];
        phone.answers = [];
        phone.grantReads = 0;
        phone.lockSetting = undefined;
        phone.opened = [];
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => mounted.root?.unmount());
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("reads the stored sign-in and opens the copy for that account before the first render, and the provider reads nothing more", async () => {
        const { draw } = await launch();

        await settle();

        expect(phone.grantReads).toBe(1);
        expect(phone.opened).toStrictEqual(["alice"]);
        expect(content()).toBe("");

        await act(async () => {
            draw();
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(content()).toBe("signed-in:alice");
        expect(phone.grantReads).toBe(1);
    });

    it("reads again when the early read failed, and still signs the person in", async () => {
        phone.grants = [new Error("keychain busy"), { user: ALICE }];

        const { draw } = await launch();

        await act(async () => {
            draw();
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(content()).toBe("signed-in:alice");
        expect(phone.grantReads).toBe(2);
    });

    it("never gives the first account's early read to whoever signs in after it", async () => {
        const { draw } = await launch();

        await act(async () => {
            draw();
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(content()).toBe("signed-in:alice");

        // A sign-out and another person's sign-in: the provider reads the store itself, and finds the new grant.
        act(() => mounted.root?.unmount());
        phone.grants = [{ user: BOB }];
        mounted.root = createRoot(mounted.container);

        await act(async () => {
            draw();
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(content()).toBe("signed-in:bob");
        expect(phone.opened).toStrictEqual(["alice"]);
    });

    it("builds nothing of the app behind a lock that is still closed, though the early reads are done", async () => {
        phone.lockSetting = "5";
        phone.answers = [false];

        const { draw } = await launch();

        await settle();

        expect(phone.opened).toStrictEqual(["alice"]);

        await act(async () => {
            draw();
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(content()).toContain("Neore is locked");
        expect(content()).not.toContain("alice");

        await act(async () => {
            [...mounted.container.querySelectorAll("button")].find((button) => button.textContent?.includes("Unlock"))?.click();
            await vi.advanceTimersByTimeAsync(0);
        });

        expect(content()).toContain("signed-in:alice");
    });
});
