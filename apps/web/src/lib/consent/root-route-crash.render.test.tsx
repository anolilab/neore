/**
 * A crash of the root route replaces the app, the consent host with it. Its error page must still read the choice, or PostHog, which
 * waits for it, never starts on that page.
 */
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from "@tanstack/react-router";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// Imported up here: the route brings the whole app with it, which takes seconds that are not the test's.
import { Route } from "@/routes/__root";

// Read as the route's imports load.
vi.hoisted(() => {
    vi.stubEnv("VITE_LUNORA_URL", "https://lunora.test");
    vi.stubEnv("VITE_SITE_URL", "https://site.test");
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: React.ReactNode }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LLM_GATEWAY_URL: "https://gateway.test", VITE_LUNORA_URL: "https://lunora.test", VITE_SITE_URL: "https://site.test" } };
});

vi.mock("@/lib/consent/consent-host", () => {
    return { default: ({ headless }: { headless?: boolean }) => <p>{headless ? "reads the choice" : "shows the banner"}</p> };
});

const Crash = (): never => {
    throw new Error("the root component crashed");
};

describe("the root route's error page", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("reads the consent choice in place of the app", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});

        const router = createRouter({
            history: createMemoryHistory(),
            routeTree: createRootRoute({ component: Crash, errorComponent: Route.options.errorComponent }),
        });

        render(<RouterProvider router={router} />);

        expect(await screen.findByText("reads the choice")).toBeTruthy();
        expect(screen.getByRole("alert")).toBeTruthy();
    });
});
