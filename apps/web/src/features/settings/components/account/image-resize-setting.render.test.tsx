import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { resizesImageAttachments, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import ImageResizeSetting from "./image-resize-setting";

// The unit-test transform does not compile Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const { session } = vi.hoisted(() => {
    return { session: { userId: undefined as string | undefined } };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: session.userId === undefined ? null : { user: { id: session.userId } } };
        },
    };
});

const SWITCH_NAME = "Resize attached images";

const MENTIONS_LOCATION = /location/;
const MENTIONS_WEIGHT_LIMIT = /3\.75 MB/;
const MENTIONS_SIDE_LIMIT = /8000 pixels/;

const defaultPreferences = useUIStateStore.getState().preferences;

const preferences = () => useUIStateStore.getState().preferences;

describe("the image resizing setting", () => {
    beforeEach(() => {
        useUIStateStore.setState({ preferences: defaultPreferences });
        session.userId = "user-a";
    });

    it("is on by default, and on for a saved set that has no key for it", () => {
        const savedBefore = Object.fromEntries(Object.entries(defaultPreferences).filter(([key]) => key !== "resizeOffUsers"));

        useUIStateStore.setState({ preferences: savedBefore as typeof defaultPreferences });

        render(<ImageResizeSetting />);

        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-checked")).toBe("true");
        expect(resizesImageAttachments(preferences(), "user-a")).toBe(true);
    });

    it("saves off for the signed-in account when switched, and on again when switched back", async () => {
        const user = userEvent.setup();

        render(<ImageResizeSetting />);

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));

        expect(preferences().resizeOffUsers).toStrictEqual({ "user-a": true });
        expect(resizesImageAttachments(preferences(), "user-a")).toBe(false);
        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-checked")).toBe("false");

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));

        expect(resizesImageAttachments(preferences(), "user-a")).toBe(true);
    });

    it("leaves a second account on the same browser with resizing on, and keeps each account's own choice", async () => {
        const user = userEvent.setup();
        const { unmount } = render(<ImageResizeSetting />);

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));
        unmount();

        session.userId = "user-b";
        render(<ImageResizeSetting />);

        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-checked")).toBe("true");
        expect(resizesImageAttachments(preferences(), "user-b")).toBe(true);

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));
        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));

        // Switching b off and on again leaves a's choice as it was.
        expect(preferences().resizeOffUsers).toStrictEqual({ "user-a": true });
    });

    it("shows resizing on, and cannot be switched, with no signed-in account", () => {
        session.userId = undefined;
        useUIStateStore.setState({ preferences: { ...defaultPreferences, resizeOffUsers: { "user-a": true } } });

        render(<ImageResizeSetting />);

        const control = screen.getByRole("switch", { name: SWITCH_NAME });

        expect(control.getAttribute("aria-checked")).toBe("true");
        expect(control.hasAttribute("disabled") || control.getAttribute("aria-disabled") === "true").toBe(true);
    });

    it("says what off costs: the embedded data stays and a larger image is refused, with the limits", () => {
        render(<ImageResizeSetting />);

        const named = (description: RegExp) => screen.queryByRole("switch", { description, name: SWITCH_NAME });

        expect(named(MENTIONS_LOCATION)).toBeTruthy();
        expect(named(MENTIONS_WEIGHT_LIMIT)).toBeTruthy();
        expect(named(MENTIONS_SIDE_LIMIT)).toBeTruthy();
    });
});
