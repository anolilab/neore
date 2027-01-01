// @vitest-environment jsdom

/** The split pane's title row carries the thread-list sheet's toggle below the desktop width, where the rail and the top bar are hidden. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});
vi.mock("@neore/ui/components/sidebar", () => {
    return {
        SidebarTrigger: ({ className, label }: { className?: string; label: string }) => (
            <button className={className} type="button">
                {label}
            </button>
        ),
    };
});

const { default: TitleRow } = await import("./title-row");

describe("TitleRow", () => {
    afterEach(cleanup);

    it("starts with the chat list's toggle, hidden from the desktop width up, then the title", () => {
        render(
            <TitleRow>
                <h1>Plan</h1>
            </TitleRow>,
        );

        const toggle = screen.getByRole("button", { name: "Toggle chat list" });

        expect(toggle.className).toContain("md:hidden");

        expect(toggle.nextElementSibling?.textContent).toBe("Plan");
        // eslint-disable-next-line testing-library/no-node-access -- the order of the row's children is what this test asserts
        expect(toggle.previousElementSibling).toBeNull();
    });
});
