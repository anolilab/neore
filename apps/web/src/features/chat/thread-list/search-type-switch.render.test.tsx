// @vitest-environment jsdom

/**
 * Threads | Messages: Mine keeps the person's choice. The Shared view shows Threads as pressed and disables Messages, and a press there
 * must not overwrite what Mine searches.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sharedView = vi.hoisted(() => {
    return { isShared: false };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/features/chat/shared/use-shared-threads", () => {
    return { useSharedView: () => sharedView };
});

const { useThreadListUIStore } = await import("./stores/thread-list-ui-store");
const { default: SearchTypeSwitch } = await import("./search-type-switch");

describe("SearchTypeSwitch", () => {
    beforeEach(() => {
        sharedView.isShared = false;
        useThreadListUIStore.setState({ searchType: "threads" });
    });

    afterEach(() => {
        cleanup();
    });

    it("sets the search type in Mine, both choices available", () => {
        render(<SearchTypeSwitch />);

        fireEvent.click(screen.getByRole("button", { name: "Messages" }));

        expect(useThreadListUIStore.getState().searchType).toBe("messages");
        expect(screen.getByRole("button", { name: "Messages" }).getAttribute("aria-pressed")).toBe("true");

        fireEvent.click(screen.getByRole("button", { name: "Threads" }));

        expect(useThreadListUIStore.getState().searchType).toBe("threads");
    });

    it("shows Threads as pressed in the Shared view and disables Messages", () => {
        sharedView.isShared = true;
        useThreadListUIStore.setState({ searchType: "messages" });
        render(<SearchTypeSwitch />);

        expect(screen.getByRole("button", { name: "Threads" }).getAttribute("aria-pressed")).toBe("true");
        expect(screen.getByRole("button", { name: "Messages" }).hasAttribute("disabled")).toBe(true);
    });

    it("leaves what Mine searches alone when Threads is pressed in the Shared view", () => {
        sharedView.isShared = true;
        useThreadListUIStore.setState({ searchType: "messages" });
        render(<SearchTypeSwitch />);

        fireEvent.click(screen.getByRole("button", { name: "Threads" }));

        expect(useThreadListUIStore.getState().searchType).toBe("messages");
    });

    it("keeps a 44px minimum on a touch screen and the compact height for a mouse", () => {
        render(<SearchTypeSwitch />);

        const { className } = screen.getByRole("button", { name: "Threads" });

        expect(className).toContain("h-7");
        expect(className).toContain("any-pointer-coarse:min-h-11");
    });
});
