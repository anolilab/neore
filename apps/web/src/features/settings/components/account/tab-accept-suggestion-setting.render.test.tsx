import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useTabSaveStatus, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import TabAcceptSuggestionSetting from "./tab-accept-suggestion-setting";

// The unit-test transform does not compile Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const SWITCH_NAME = "Accept the suggested next prompt with Tab";

const HELP_TEXT = /After a reply, an empty composer can show a suggested next prompt/;
const SAVE_WARNING = /this browser did not save it/;

const defaultPreferences = useUIStateStore.getState().preferences;

describe("the Tab-to-accept setting", () => {
    beforeEach(() => {
        useUIStateStore.setState({ preferences: defaultPreferences });
        useTabSaveStatus.setState({ unsaved: undefined });
    });

    // Runs on a failed assertion too, so a broken `setItem` never reaches the next test's setup.
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("is on by default, and on for a saved set that has no key for it", () => {
        const savedBefore = Object.fromEntries(Object.entries(defaultPreferences).filter(([key]) => key !== "acceptSuggestionWithTab"));

        useUIStateStore.setState({ preferences: savedBefore as typeof defaultPreferences });

        render(<TabAcceptSuggestionSetting />);

        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-checked")).toBe("true");
    });

    it("saves off when switched, and on again when switched back", async () => {
        const user = userEvent.setup();

        render(<TabAcceptSuggestionSetting />);

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));

        expect(useUIStateStore.getState().preferences.acceptSuggestionWithTab).toBe(false);
        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-checked")).toBe("false");

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));

        expect(useUIStateStore.getState().preferences.acceptSuggestionWithTab).toBe(true);
    });

    it("keeps the switch as set and says so when the browser refuses the save", async () => {
        const user = userEvent.setup();

        vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
            throw new DOMException("storage full", "QuotaExceededError");
        });

        render(<TabAcceptSuggestionSetting />);

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));

        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-checked")).toBe("false");
        expect(screen.getByRole("alert").textContent).toContain("this browser did not save it");
        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-describedby")).toContain(screen.getByRole("alert").id);
        expect(screen.getByRole("switch", { name: SWITCH_NAME, description: HELP_TEXT })).toBeTruthy();
        expect(screen.getByRole("switch", { name: SWITCH_NAME, description: SAVE_WARNING })).toBeTruthy();
    });

    it("shows the warning when the browser refuses a reset that turns Tab back on, and clears it on the next save", async () => {
        useUIStateStore.getState().setUserPreferences({ acceptSuggestionWithTab: false });
        expect(useTabSaveStatus.getState().unsaved).toBeUndefined();

        vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
            throw new DOMException("storage full", "QuotaExceededError");
        });

        render(<TabAcceptSuggestionSetting />);

        act(() => {
            try {
                useUIStateStore.getState().resetUserPreferences();
            } catch {
                // The refused write surfaces to the caller.
            }
        });

        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-checked")).toBe("true");
        expect(screen.getByRole("switch", { name: SWITCH_NAME, description: SAVE_WARNING })).toBeTruthy();

        act(() => {
            useUIStateStore.getState().setUserPreferences({ showTimestamps: false });
        });

        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("keeps the warning until a snapshot that holds the Tab value is written, whichever setting writes it", async () => {
        const user = userEvent.setup();

        vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
            throw new DOMException("storage full", "QuotaExceededError");
        });

        render(<TabAcceptSuggestionSetting />);

        await user.click(screen.getByRole("switch", { name: SWITCH_NAME }));

        expect(screen.getByRole("alert")).toBeTruthy();
        expect(screen.getByRole("switch", { name: SWITCH_NAME, description: SAVE_WARNING })).toBeTruthy();

        act(() => {
            useUIStateStore.getState().setUserPreferences({ showTimestamps: false });
        });

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("switch", { name: SWITCH_NAME }).getAttribute("aria-describedby")).not.toContain("unsaved");
        expect(screen.getByRole("switch", { name: SWITCH_NAME, description: HELP_TEXT })).toBeTruthy();
        expect(screen.queryByRole("switch", { name: SWITCH_NAME, description: SAVE_WARNING })).toBeNull();
    });
});
