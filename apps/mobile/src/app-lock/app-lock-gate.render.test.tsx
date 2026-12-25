// @vitest-environment jsdom

/** Renders the real gate and settings over the real lock, with the phone's prompt, its store and the app's place on the phone played by the test. */
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APP_LOCK_KEY } from "./lock-setting";

const phone = vi.hoisted(() => {
    return {
        /** What the system's prompt answers: a person who is known, or not. */
        answers: [] as boolean[],
        asked: 0,
        auth: { signOut: vi.fn(async () => {}), status: "signed-in" as "loading" | "signed-in" | "signed-out" },
        hidden: [] as boolean[],
        level: 3,
        move: undefined as ((state: string) => void) | undefined,
        os: "ios",
        splashHidden: 0,
        state: "active",
        stored: new Map<string, string>(),
    };
});

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-local-authentication"), () => ({
    authenticateAsync: async () => {
        phone.asked += 1;

        return { success: phone.answers.shift() ?? true };
    },
    getEnrolledLevelAsync: async () => phone.level,
    SecurityLevel: { NONE: 0 },
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-screen-capture"), () => {
    const note = (isHidden: boolean) => async () => {
        phone.hidden.push(isHidden);
    };

    return {
        allowScreenCaptureAsync: note(false),
        disableAppSwitcherProtectionAsync: note(false),
        enableAppSwitcherProtectionAsync: note(true),
        preventScreenCaptureAsync: note(true),
    } as never;
});

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-secure-store"), () => ({
    getItemAsync: async (key: string) => phone.stored.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
        phone.stored.set(key, value);
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-splash-screen"), () => ({
    hideAsync: async () => {
        phone.splashHidden += 1;
    },
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("react-native-screens"), () => ({ FullWindowOverlay: ({ children }: { children: ReactNode }) => <div data-cover="ios">{children}</div> } as never));

// eslint-disable-next-line no-restricted-syntax -- the session comes from the app's provider, absent here
vi.mock(import("@/auth/auth-state"), () => ({ useAuth: () => phone.auth } as never));

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: () => {} },
    AppState: {
        addEventListener: (_event: string, listener: (state: string) => void) => {
            phone.move = listener;

            return { remove: () => {} };
        },
        get currentState() {
            return phone.state;
        },
    },
    BackHandler: { exitApp: () => {} },
    Keyboard: { dismiss: () => {} },
    Modal: ({ children }: { children: ReactNode }) => <div data-cover="android">{children}</div>,
    Platform: {
        get OS() {
            return phone.os;
        },
    },
    Pressable: ({ children, disabled, onPress }: { children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
            <button disabled={disabled} onClick={onPress} type="button">{children}</button>
    ),
    Switch: ({ disabled, onValueChange, value }: { disabled?: boolean; onValueChange: (isOn: boolean) => void; value: boolean }) => (
            <input checked={value} disabled={disabled} onChange={() => onValueChange(!value)} type="checkbox" />
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ accessibilityElementsHidden, children }: { accessibilityElementsHidden?: boolean; children: ReactNode }) => <div data-hidden={accessibilityElementsHidden}>{children}</div>,
} as never));

const mounted: { container: HTMLElement; root?: Root } = { container: document.createElement("div") };

const settle = async (work: () => void = () => {}) => {
    await act(async () => {
        work();
        await vi.advanceTimersByTimeAsync(0);
    });
};

/** A launch of the app: the lock is made anew. */
const launch = async () => {
    vi.resetModules();

    const { AppLockGate } = await import("./app-lock-gate");
    const { AppLockSettings } = await import("./app-lock-settings");

    const draw = () => {
        mounted.root?.render(
            <AppLockGate>
                <p>Secret chat</p>
                <AppLockSettings />
            </AppLockGate>,
        );
    };

    await settle(draw);

    return draw;
};

const content = (): string => mounted.container.textContent ?? "";
const cover = (): string | null => mounted.container.querySelector<HTMLElement>("[data-cover]")?.dataset.cover ?? null;
const press = async (label: string) => {
    await settle(() => [...mounted.container.querySelectorAll("button")].find((button) => button.textContent?.includes(label))?.click());
};
const move = async (state: string) => {
    phone.state = state;
    await settle(() => phone.move?.(state));
};

describe("the app's lock", () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        phone.answers = [];
        phone.asked = 0;
        phone.auth = { signOut: vi.fn(async () => {}), status: "signed-in" };
        phone.hidden = [];
        phone.level = 3;
        phone.os = "ios";
        phone.splashHidden = 0;
        phone.state = "active";
        phone.stored = new Map();
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => mounted.root?.unmount());
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("shows the app at once when it is off", async () => {
        await launch();

        expect(content()).toContain("Secret chat");
        expect(cover()).toBeNull();
        expect(phone.asked).toBe(0);
        expect(phone.hidden).toStrictEqual([]);
    });

    it("builds nothing of the app at a locked launch until the person is known, and asks once by itself", async () => {
        phone.stored.set(APP_LOCK_KEY, "5");
        phone.answers = [false, true];
        await launch();

        expect(phone.asked).toBe(1);
        expect(content()).toContain("Neore is locked");
        expect(content()).not.toContain("Secret chat");
        expect(phone.splashHidden).toBeGreaterThan(0);
        expect(phone.hidden).toStrictEqual([true]);

        // The closed prompt gives the app back to the front.
        await move("inactive");
        await move("active");

        expect(phone.asked).toBe(1);

        await press("Unlock");

        expect(content()).toContain("Secret chat");
        expect(cover()).toBeNull();
    });

    it.each(["ios", "android"])("covers the open app on %s while it is out of front, and keeps it as it was behind the lock", async (os) => {
        phone.os = os;
        phone.stored.set(APP_LOCK_KEY, "5");
        await launch();
        await move("background");

        expect(cover()).toBe(os);
        expect(content()).not.toContain("Neore is locked");

        phone.answers = [false];
        vi.setSystemTime(Date.now() + 5 * 60_000);
        await move("active");

        expect(content()).toContain("Neore is locked");
        expect(mounted.container.querySelector("[data-hidden='true']")?.textContent).toContain("Secret chat");

        await press("Unlock");

        expect(cover()).toBeNull();
        expect(mounted.container.querySelector("[data-hidden='true']")).toBeNull();
    });

    it("asks as the app comes to the front after a launch in the background", async () => {
        phone.stored.set(APP_LOCK_KEY, "60");
        phone.state = "background";
        await launch();

        expect(phone.asked).toBe(0);

        await move("active");

        expect(phone.asked).toBe(1);
        expect(content()).toContain("Secret chat");
    });

    it("lets a person out by signing out, and locks nothing while nobody is signed in", async () => {
        phone.stored.set(APP_LOCK_KEY, "0");
        phone.answers = [false];

        const draw = await launch();

        await press("Sign out");

        expect(phone.auth.signOut).toHaveBeenCalledOnce();

        phone.auth = { ...phone.auth, status: "signed-out" };
        await settle(draw);

        expect(cover()).toBeNull();

        // The next sign-in is its own proof.
        phone.auth = { ...phone.auth, status: "signed-in" };
        await settle(draw);

        expect(cover()).toBeNull();
        expect(phone.asked).toBe(1);
    });

    it("is turned on and off in Settings by the phone's owner only", async () => {
        await launch();

        const toggle = async () => {
            await settle(() => mounted.container.querySelector("input")?.click());
        };

        phone.level = 0;
        await toggle();

        expect(content()).toContain("This phone has no screen lock.");
        expect(phone.stored.size).toBe(0);

        phone.level = 3;
        await toggle();

        expect(phone.stored.get(APP_LOCK_KEY)).toBe("1");
        expect(content()).toContain("◉ 1 min");
        expect(phone.hidden).toStrictEqual([true]);

        await press("15 min");

        expect(phone.stored.get(APP_LOCK_KEY)).toBe("15");

        phone.answers = [false];
        await toggle();

        expect(content()).toContain("Nothing was changed");
        expect(phone.stored.get(APP_LOCK_KEY)).toBe("15");

        await toggle();

        expect(phone.stored.get(APP_LOCK_KEY)).toBe("off");
        expect(phone.hidden.at(-1)).toBe(false);
    });
});
