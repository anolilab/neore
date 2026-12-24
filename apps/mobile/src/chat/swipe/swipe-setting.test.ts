import { describe, expect, it, vi } from "vitest";

import { createSwipeSetting, DEFAULT_SWIPE_ACTIONS } from "./swipe-setting";

const storeWith = (stored: string | null) => {
    return { getItem: vi.fn<(key: string) => Promise<string | null>>(async () => stored), setItem: vi.fn<(key: string, value: string) => Promise<void>>(async () => {}) };
};

describe("the swipe actions setting", () => {
    it("holds the defaults until the stored choice was read, and tells the list", async () => {
        const setting = createSwipeSetting(storeWith("delete,none"));
        const listener = vi.fn<() => void>();

        setting.subscribe(listener);

        expect(setting.get()).toStrictEqual(DEFAULT_SWIPE_ACTIONS);

        await setting.load();

        expect(setting.get()).toStrictEqual({ left: "delete", right: "none" });
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it("never turns a value it does not know into a delete", async () => {
        const setting = createSwipeSetting(storeWith("shred,delete"));

        await setting.load();

        expect(setting.get()).toStrictEqual({ left: DEFAULT_SWIPE_ACTIONS.left, right: "delete" });
    });

    it("keeps a choice made while the stored one was still being read", async () => {
        const store = storeWith("none,none");
        const setting = createSwipeSetting(store);
        const loading = setting.load();

        await setting.set("left", "snooze");
        await loading;

        expect(setting.get()).toStrictEqual({ left: "snooze", right: DEFAULT_SWIPE_ACTIONS.right });
        expect(store.setItem).toHaveBeenCalledExactlyOnceWith(expect.any(String), "snooze,snooze");
    });

    it("takes a choice back that could not be stored", async () => {
        const store = storeWith(null);
        const setting = createSwipeSetting(store);

        store.setItem.mockRejectedValueOnce(new Error("locked"));

        await expect(setting.set("left", "delete")).rejects.toThrow("locked");
        expect(setting.get()).toStrictEqual(DEFAULT_SWIPE_ACTIONS);
    });
});
