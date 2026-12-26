import { afterEach, describe, expect, it, vi } from "vitest";

import { releaseBrowserPush, renewBrowserPush } from "./web-push-client";

const installPush = (subscription: { endpoint: string; unsubscribe: () => Promise<boolean> } | null): void => {
    vi.stubGlobal("Notification", { permission: "granted" });
    vi.stubGlobal("PushManager", vi.fn());
    Object.defineProperty(navigator, "serviceWorker", {
        configurable: true,
        value: {
            getRegistration: async () => {
                return { active: {}, pushManager: { getSubscription: async () => subscription } };
            },
        },
    });
};

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
});

describe(releaseBrowserPush, () => {
    it("drops the subscription on the server and in the browser", async () => {
        const unsubscribe = vi.fn(async () => true);
        const dropOnServer = vi.fn(async () => null);

        installPush({ endpoint: "https://push.example/abc", unsubscribe });

        await releaseBrowserPush(dropOnServer);

        expect(dropOnServer).toHaveBeenCalledWith("https://push.example/abc");
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it("does nothing without a subscription", async () => {
        const dropOnServer = vi.fn(async () => null);

        installPush(null);

        await releaseBrowserPush(dropOnServer);

        expect(dropOnServer).not.toHaveBeenCalled();
    });

    it("never throws when the server refuses", async () => {
        const unsubscribe = vi.fn(async () => true);

        installPush({ endpoint: "https://push.example/abc", unsubscribe });

        await expect(
            releaseBrowserPush(async () => {
                throw new Error("signed out");
            }),
        ).resolves.toBeUndefined();
        expect(unsubscribe).toHaveBeenCalledOnce();
    });

    it("does not hold the sign-out past its deadline", async () => {
        vi.useFakeTimers();
        installPush({ endpoint: "https://push.example/abc", unsubscribe: async () => true });

        const release = releaseBrowserPush(async () => await new Promise(() => {}), 50);

        await vi.advanceTimersByTimeAsync(60);

        await expect(release).resolves.toBeUndefined();
    });
});

describe(renewBrowserPush, () => {
    const endpoint = "https://push.example/abc";
    const keys = { auth: "auth", p256dh: "key" };

    it.each([
        ["registers a subscription the server knows from an earlier sign-in", { current: false, subscribed: true }, 1],
        ["leaves one of the open sign-in alone", { current: true, subscribed: true }, 0],
        ["leaves one the account does not hold alone", { current: false, subscribed: false }, 0],
    ])("%s", async (_case, status, times) => {
        const register = vi.fn(async () => null);

        const subscription = { endpoint, toJSON: vi.fn().mockReturnValue({ endpoint, keys }), unsubscribe: async () => true };

        installPush(subscription);

        await renewBrowserPush(async () => status, register);

        expect(register).toHaveBeenCalledTimes(times);
        expect(register.mock.calls).toMatchObject(Array.from({ length: times }, () => [{ endpoint, keys }]));
    });
});
