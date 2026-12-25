import { describe, expect, it, vi } from "vitest";

import type { TravelClient } from "./travel-check";
import { createTravelCheck, TRAVEL_ZONE_KEY } from "./travel-check";

const USER = "user-a";

const setup = (settings: { autoUpdateTimezone?: boolean; timezone?: string } | null) => {
    const items = new Map<string, string>();
    const phone = { zone: "America/New_York" };
    const mutation = vi.fn(async () => {});
    const client = { mutation, query: vi.fn(async (): Promise<unknown> => settings) };
    const travel = createTravelCheck({
        client: () => client as unknown as TravelClient,
        deviceZone: () => phone.zone,
        now: () => Date.UTC(2026, 11, 24),
        store: {
            deleteItem: async (key) => {
                items.delete(key);
            },
            getItem: async (key) => items.get(key) ?? null,
            setItem: async (key, value) => {
                items.set(key, value);
            },
        },
    });

    return { client, items, mutation, phone, travel };
};

describe("travel check on the phone", () => {
    it("offers the phone's zone, changes nothing by itself, and stays quiet once the person kept theirs", async () => {
        const { mutation, travel } = setup({ timezone: "Europe/Berlin" });

        expect(await travel.check(USER)).toStrictEqual({ deviceZone: "America/New_York", kind: "offer", savedZone: "Europe/Berlin" });
        expect(mutation).not.toHaveBeenCalled();

        await travel.keep(USER, "America/New_York");
        expect(await travel.check(USER)).toBeUndefined();
        // Another account on this phone was never asked.
        expect(await travel.check("user-b")).toMatchObject({ kind: "offer" });
    });

    it("switches by itself only when that is on and the phone moved, never queueing the write for later", async () => {
        const { mutation, phone, travel } = setup({ autoUpdateTimezone: true, timezone: "Europe/Berlin" });

        phone.zone = "Europe/Berlin";
        expect(await travel.check(USER)).toBeUndefined();

        phone.zone = "America/New_York";
        expect(await travel.check(USER)).toStrictEqual({ deviceZone: "America/New_York", kind: "updated" });
        expect(mutation).toHaveBeenCalledExactlyOnceWith(expect.anything(), { timezone: "America/New_York" }, { onlineOnly: true });
    });

    it("answers an automatic switch until it was shown, so a screen that left meanwhile does not hide it", async () => {
        const { mutation, phone, travel } = setup({ autoUpdateTimezone: true, timezone: "Europe/Berlin" });

        phone.zone = "Europe/Berlin";
        await travel.check(USER);
        phone.zone = "America/New_York";
        await travel.check(USER);

        expect(await travel.check(USER)).toMatchObject({ kind: "updated" });
        expect(mutation).toHaveBeenCalledOnce();

        travel.told();
        expect(await travel.check("user-b")).toMatchObject({ kind: "offer" });
    });

    it("lets a sign-out through while the settings are still being read, and that read then changes nothing", async () => {
        const { client, items, mutation, travel } = setup({ autoUpdateTimezone: true, timezone: "Europe/Berlin" });
        const read = Promise.withResolvers<unknown>();

        client.query.mockReturnValueOnce(read.promise);

        const look = travel.check(USER);

        await travel.clear();
        read.resolve({ autoUpdateTimezone: true, timezone: "Europe/Berlin" });

        expect(await look).toBeUndefined();
        expect(items.has(TRAVEL_ZONE_KEY)).toBe(false);
        expect(mutation).not.toHaveBeenCalled();
    });

    it("offers after an automatic switch that failed, instead of trying again", async () => {
        const { mutation, phone, travel } = setup({ autoUpdateTimezone: true, timezone: "Europe/Berlin" });

        phone.zone = "Europe/Berlin";
        await travel.check(USER);
        phone.zone = "America/New_York";
        mutation.mockRejectedValueOnce(new Error("offline"));

        await expect(travel.check(USER)).rejects.toThrow("offline");
        expect(await travel.check(USER)).toMatchObject({ kind: "offer" });
    });

    it("forgets everything on a sign-out", async () => {
        const { items, travel } = setup({ timezone: "Europe/Berlin" });

        await travel.keep(USER, "America/New_York");
        await travel.clear();

        expect(items.has(TRAVEL_ZONE_KEY)).toBe(false);
    });
});
