/** The crash screen replaces the app, and with it the code that reads the consent choice PostHog waits for. */
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import GlobalErrorBoundaryProvider from "./global-error-boundary-provider";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: React.ReactNode }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/analytics/posthog-client", () => {
    return { captureException: vi.fn() };
});

vi.mock("@/lib/consent/consent-host", () => {
    return { default: ({ headless }: { headless?: boolean }) => <p>{headless ? "reads the choice" : "shows the banner"}</p> };
});

const Crash = (): never => {
    throw new Error("crashed on first render");
};

describe(GlobalErrorBoundaryProvider, () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reads the choice from the crash screen, and not beside a working app", () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "group").mockImplementation(() => {});
        vi.spyOn(console, "groupEnd").mockImplementation(() => {});

        const { unmount } = render(
            <GlobalErrorBoundaryProvider>
                <p>the app</p>
            </GlobalErrorBoundaryProvider>,
        );

        expect(screen.queryByText("reads the choice")).toBeNull();
        unmount();

        render(
            <GlobalErrorBoundaryProvider>
                <Crash />
            </GlobalErrorBoundaryProvider>,
        );

        expect(screen.getByText("reads the choice")).toBeTruthy();
    });
});
