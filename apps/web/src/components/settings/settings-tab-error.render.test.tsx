// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/lib/errors", () => {
    return { ErrorUtilities: { getUserMessage: (error: Error) => error.message } };
});

const { default: SettingsTabError } = await import("./settings-tab-error");

describe("SettingsTabError", () => {
    it("offers a page reload next to Try Again when a chunk failed to load", () => {
        render(<SettingsTabError error={new Error("Failed to fetch dynamically imported module: /assets/card.js")} onRetry={() => {}} />);

        expect(screen.getByRole("button", { name: "Try Again" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Reload the page" })).toBeTruthy();
    });

    it("offers no reload for another failure", () => {
        render(<SettingsTabError error={new Error("Forbidden")} onRetry={() => {}} />);

        expect(screen.queryByRole("button", { name: "Reload the page" })).toBeNull();
    });
});
