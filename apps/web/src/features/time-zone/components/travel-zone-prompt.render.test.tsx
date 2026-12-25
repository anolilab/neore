/** The travel prompt: it asks, remembers a "keep" per zone, and switches by itself only for a person who turned that on. */
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readTravelMemory, writeTravelMemory } from "../lib/travel-memory";
import TravelZonePrompt from "./travel-zone-prompt";

interface Offer {
    action: { onClick: () => void };
    cancel: { onClick: () => void };
    onDismiss: () => void;
}

const state = vi.hoisted(() => {
    return {
        deviceZone: "America/New_York",
        mutate: vi.fn(),
        settings: undefined as { autoUpdateTimezone?: boolean; timezone?: string } | undefined,
        toast: { dismiss: vi.fn(), error: vi.fn(), info: vi.fn(), success: vi.fn() },
    };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});
vi.mock("sonner", () => {
    return { toast: state.toast };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-a" } } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUpdateUserSettings: () => {
            return { mutate: state.mutate };
        },
        useUserSettings: () => {
            return { data: state.settings };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});
vi.mock("../lib/zones", () => {
    return { browserTimeZone: () => state.deviceZone };
});

const offer = (): Offer => state.toast.info.mock.lastCall?.[1] as Offer;

beforeEach(() => {
    state.deviceZone = "America/New_York";
    state.settings = { timezone: "Europe/Berlin" };
});

afterEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
});

describe("travel prompt", () => {
    it("asks when the device is in another zone, and switches only when told to", () => {
        render(<TravelZonePrompt />);

        expect(state.toast.info).toHaveBeenCalledOnce();
        expect(state.mutate).not.toHaveBeenCalled();

        act(() => offer().action.onClick());

        expect(state.mutate.mock.lastCall?.[0]).toStrictEqual({ timezone: "America/New_York" });
    });

    it("does not ask again for a zone the person kept out of, and asks for the next one", () => {
        const { unmount } = render(<TravelZonePrompt />);

        act(() => offer().cancel.onClick());
        unmount();
        state.toast.info.mockClear();

        render(<TravelZonePrompt />).unmount();
        expect(state.toast.info).not.toHaveBeenCalled();

        state.deviceZone = "Asia/Tokyo";
        render(<TravelZonePrompt />);
        expect(state.toast.info).toHaveBeenCalledOnce();
    });

    it("takes the close button as a keep, and closing the offer itself as no answer", () => {
        // The real toast calls `onDismiss` however it closes.
        state.toast.dismiss.mockImplementation(() => offer()?.onDismiss());

        const { rerender, unmount } = render(<TravelZonePrompt />);

        // Switched in Settings meanwhile: the offer closes, and New York stays a zone to ask about.
        state.settings = { timezone: "America/New_York" };
        rerender(<TravelZonePrompt />);
        expect(readTravelMemory("user-a").dismissed).toStrictEqual([]);

        state.settings = { timezone: "Europe/Berlin" };
        rerender(<TravelZonePrompt />);
        unmount();
        expect(state.toast.dismiss).toHaveBeenLastCalledWith("travel-zone");
        expect(readTravelMemory("user-a").dismissed).toStrictEqual([]);

        render(<TravelZonePrompt />);
        act(() => offer().onDismiss());
        expect(readTravelMemory("user-a").dismissed).toStrictEqual(["America/New_York"]);
    });

    it("switches by itself when that is on and this device moved, and asks if the switch failed", () => {
        state.settings = { autoUpdateTimezone: true, timezone: "Europe/Berlin" };
        writeTravelMemory("user-a", { dismissed: [], lastZone: "Europe/Berlin" });

        const { unmount } = render(<TravelZonePrompt />);

        expect(state.mutate.mock.lastCall?.[0]).toStrictEqual({ timezone: "America/New_York" });
        expect(state.toast.info).not.toHaveBeenCalled();
        expect(readTravelMemory("user-a").lastZone).toBe("America/New_York");

        // The save failed, so the account still says Berlin: the next look asks instead of trying for ever.
        unmount();
        state.mutate.mockClear();
        render(<TravelZonePrompt />);

        expect(state.mutate).not.toHaveBeenCalled();
        expect(state.toast.info).toHaveBeenCalledOnce();
    });

    it("says nothing at home, before the settings have loaded, or for an account with no zone", () => {
        state.deviceZone = "Europe/Vienna";
        render(<TravelZonePrompt />).unmount();

        state.deviceZone = "America/New_York";
        state.settings = undefined;
        render(<TravelZonePrompt />).unmount();

        state.settings = {};
        render(<TravelZonePrompt />).unmount();

        expect(state.toast.info).not.toHaveBeenCalled();
    });
});
