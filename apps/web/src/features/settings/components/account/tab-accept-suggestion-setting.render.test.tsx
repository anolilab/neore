import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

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

const defaultPreferences = useUIStateStore.getState().preferences;

describe("the Tab-to-accept setting", () => {
    beforeEach(() => {
        useUIStateStore.setState({ preferences: defaultPreferences });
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
});
