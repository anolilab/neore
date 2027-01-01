// @vitest-environment jsdom

/** The phone sidebar sheet: on a touch screen focus stays on the sheet, so a search field at its top does not raise the keyboard. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line no-restricted-syntax -- vi.mock is hoisted; there is nothing to inject into
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});

const { Sidebar, SidebarProvider, useSidebar } = await import("./sidebar");

const state = { isCoarse: true };

const Opener = () => {
    const { setState } = useSidebar("left");

    return (
        <button
            onClick={() => {
                setState({ isMobileOpen: true });
            }}
            type="button"
        >
            open
        </button>
    );
};

// React only batches updates inside `act` when this flag is set.
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

const host = document.createElement("div");

document.body.append(host);

const root = createRoot(host);
const SEARCH = '[aria-label="Search chats"]';

const openSheet = async (): Promise<HTMLElement> => {
    act(() => {
        root.render(
            <SidebarProvider sidebarNames={["left"]}>
                <Opener />
                <Sidebar name="left">
                    <input aria-label="Search chats" />
                    <a href="/x">Home</a>
                </Sidebar>
            </SidebarProvider>,
        );
    });
    await act(async () => {
        (host.querySelector("button") as HTMLButtonElement).click();
    });

    // Base UI moves focus a frame after it mounts.
    await act(async () => {
        await vi.waitFor(() => {
            expect(document.querySelector('[role="dialog"]')?.contains(document.activeElement)).toBe(true);
        });
    });

    return document.querySelector('[role="dialog"]') as HTMLElement;
};

describe("Sidebar sheet focus", () => {
    beforeEach(() => {
        // The width query makes the sidebar a sheet; the pointer query says whether the screen is a touch screen.
        vi.stubGlobal("matchMedia", (query: string) => {
            return {
                addEventListener: vi.fn(),
                addListener: vi.fn(),
                matches: query.includes("pointer: coarse") ? state.isCoarse : true,
                media: query,
                removeEventListener: vi.fn(),
                removeListener: vi.fn(),
            };
        });
    });

    afterEach(() => {
        act(() => root.render(<></>));
    });

    it("keeps focus on the sheet, not its search field, on a touch screen", async () => {
        state.isCoarse = true;

        const dialog = await openSheet();

        expect(dialog.contains(document.activeElement)).toBe(true);
        expect(document.activeElement).not.toBe(document.querySelector(SEARCH));
    });

    it("keeps the default, the first control, with a mouse or keyboard", async () => {
        state.isCoarse = false;
        await openSheet();

        expect(document.activeElement).toBe(document.querySelector(SEARCH));
    });
});
