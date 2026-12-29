// @vitest-environment jsdom
/** Whether an alert shows while the app is open: the handler the app gives the system, against the chat on screen. */
import type { NotificationBehavior } from "expo-notifications";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatOnScreen } from "./chat-on-screen";
import { configurePhoneNotifications } from "./phone-push";

interface Incoming {
    request: { content: { data: unknown }; trigger: unknown };
}

const device = vi.hoisted(() => {
    return {
        appState: "active",
        handle: undefined as ((notification: Incoming) => Promise<NotificationBehavior>) | undefined,
        lock: { isCovered: false, status: "open" },
    };
});

/* eslint-disable no-restricted-syntax -- the phone's own modules: none of them loads outside the app */
vi.mock(import("expo-constants"), () => ({ default: {} } as never));
vi.mock(import("expo-crypto"), () => ({} as never));
vi.mock(import("expo-secure-store"), () => ({} as never));
vi.mock(import("expo-task-manager"), () => ({} as never));
vi.mock(import("expo-notifications"), () => ({
    AndroidImportance: { HIGH: 4 },
    setNotificationHandler: ({ handleNotification }: { handleNotification: typeof device.handle }) => {
        device.handle = handleNotification;
    },
} as never));
vi.mock(import("react-native"), () => ({
    AppState: {
        get currentState() {
            return device.appState;
        },
    },
    Platform: { OS: "ios" },
} as never));
vi.mock(import("../app-lock/phone-lock"), () => ({ appLock: { get: () => device.lock } } as never));
vi.mock(import("../auth/secure-store"), () => ({} as never));
vi.mock(import("../lib/config"), () => ({} as never));
vi.mock(import("./approval-actions"), () => ({} as never));
vi.mock(import("./background-task"), () => ({} as never));
/* eslint-enable no-restricted-syntax */

const Screen = ({ isFocused, isRefused }: { isFocused: boolean; isRefused: boolean }) => {
    useChatOnScreen({ isFocused, isRefused, threadId: "t1" });

    return null;
};

/** An alert for the chat `t1` that says what its screen shows too, unless `data` says otherwise. */
const isShown = async (data: { approvalId?: string; shownInChat?: string; threadId?: string } = {}, trigger?: { channelId: string; type: string }) => {
    const behavior = await device.handle?.({
        request: { content: { data: { notificationId: "n1", shownInChat: "true", threadId: "t1", ...data } }, trigger: trigger ?? { payload: {} } },
    });

    expect(behavior).toMatchObject({ shouldPlaySound: false, shouldShowList: behavior?.shouldShowBanner });

    return behavior?.shouldShowBanner;
};

describe("an alert that arrives while the app is open", () => {
    let root: ReturnType<typeof createRoot>;

    const look = ({ isFocused = true, isRefused = false } = {}) => act(() => root.render(<Screen isFocused={isFocused} isRefused={isRefused} />));

    beforeEach(async () => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        device.appState = "active";
        device.lock = { isCovered: false, status: "open" };
        root = createRoot(document.createElement("div"));
        await configurePhoneNotifications();
    });

    afterEach(() => {
        act(() => root.unmount());
    });

    it("shows no banner for the chat on screen, and does for another one or once the chat is covered or refused", async () => {
        look();

        expect(await isShown()).toBe(false);
        expect(await isShown({ threadId: "t2" })).toBe(true);

        look({ isFocused: false });

        expect(await isShown()).toBe(true);

        look({ isRefused: true });

        expect(await isShown()).toBe(true);
    });

    it("shows no banner for the alert Android's task posts itself, which carries the ids as its data", async () => {
        look();

        expect(await isShown({}, { channelId: "default", type: "channel" })).toBe(false);
    });

    it("keeps the banner for a request the chat's screen has no card for", async () => {
        look();

        expect(await isShown({ shownInChat: undefined })).toBe(true);
        expect(await isShown({ approvalId: "a1", shownInChat: undefined })).toBe(true);
    });

    it("keeps the banner while the app is not in front, or its lock covers the chat", async () => {
        look();
        device.appState = "background";

        expect(await isShown()).toBe(true);

        device.appState = "active";
        device.lock = { isCovered: false, status: "locked" };

        expect(await isShown()).toBe(true);

        device.lock = { isCovered: true, status: "open" };

        expect(await isShown()).toBe(true);
    });
});
