// @vitest-environment jsdom

/** The Code workspace: a device list that cannot be read puts the setup steps and their retry over saved tabs. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: text };
        },
    };
});

// The steps stand in as a marker; their own behaviour has its tests.
vi.mock("@/features/code/components/code-setup", () => {
    return { default: () => <div>Setup steps</div> };
});

vi.mock("@/features/code/components/host-details", () => {
    return { default: ({ host }: { host: { name: string } }) => <div>Details of {host.name}</div> };
});

const { default: CodeWorkspace } = await import("./code-workspace");
const { useCodeLayoutStore } = await import("../stores/code-layout-store");

const HOST = { _id: "device_1", name: "Studio MacBook" };
const SAVED = { activePane: 0, panes: [{ active: "host:device_1", tabs: ["host:device_1"] }], split: 50 };

describe("CodeWorkspace", () => {
    beforeEach(() => {
        // The tab list measures itself with a ResizeObserver, which it constructs; the shared setup's stub cannot be.
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
        vi.stubGlobal("matchMedia", (query: string) => {
            return { addEventListener: () => {}, matches: false, media: query, removeEventListener: () => {} };
        });
        localStorage.setItem("code-layout", JSON.stringify({ state: { layout: SAVED }, version: 1 }));
    });

    afterEach(() => {
        cleanup();
        localStorage.clear();
        vi.unstubAllGlobals();
    });

    it("shows the steps over saved tabs while no device list could be read, and keeps the tabs for when one answers", async () => {
        const { rerender } = render(<CodeWorkspace devices={undefined} devicesFailed now={0} setup="needed" />);

        // The saved layout is read in an effect.
        await act(async () => {
            await Promise.resolve();
        });

        expect(screen.getByText("Setup steps")).toBeTruthy();
        expect(screen.queryByRole("tab")).toBeNull();
        expect(useCodeLayoutStore.getState().layout.panes[0]?.tabs).toEqual(["host:device_1"]);

        rerender(<CodeWorkspace devices={[HOST as never]} now={0} setup="ready" />);

        expect(await screen.findByText("Details of Studio MacBook")).toBeTruthy();
        expect(screen.queryByText("Setup steps")).toBeNull();
    });

    it("keeps the tabs when a refresh fails over a list already read", async () => {
        render(<CodeWorkspace devices={[HOST as never]} devicesFailed now={0} setup="needed" />);

        expect(await screen.findByText("Details of Studio MacBook")).toBeTruthy();
        expect(screen.queryByText("Setup steps")).toBeNull();
    });
});
