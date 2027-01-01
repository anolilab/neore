// @vitest-environment jsdom

/** The split pane's title row carries the thread-list sheet's toggle below the desktop width, where the rail and the top bar are hidden. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const unread = vi.hoisted(() => {
    return { badge: undefined as string | undefined, label: "Notifications" };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});
vi.mock("@/features/notifications/hooks/use-unread-notifications", () => {
    return { default: () => unread };
});
vi.mock("@neore/ui/components/sidebar", () => {
    return {
        SidebarTrigger: ({ label }: { label: string }) => <button type="button">{label}</button>,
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

        // eslint-disable-next-line testing-library/no-node-access -- the box around the toggle carries its place in the row
        const toggle = screen.getByRole("button", { name: "Toggle chat list" }).parentElement as HTMLElement;

        expect(toggle.className).toContain("md:hidden");

        expect(toggle.nextElementSibling?.textContent).toBe("Plan");
        // eslint-disable-next-line testing-library/no-node-access -- the order of the row's children is what this test asserts
        expect(toggle.previousElementSibling).toBeNull();
    });

    it("says how many notifications are unread on the toggle, and nothing about them when there are none", () => {
        unread.badge = "99+";
        unread.label = "Notifications, 99+ unread";

        const view = render(<TitleRow>Plan</TitleRow>);

        expect(screen.getByRole("button", { name: "Toggle chat list. Notifications, 99+ unread" })).toBeTruthy();
        expect(screen.getByText("99+")).toBeTruthy();

        unread.badge = undefined;
        unread.label = "Notifications";
        view.rerender(<TitleRow>Plan</TitleRow>);

        expect(screen.getByRole("button", { name: "Toggle chat list" })).toBeTruthy();
        expect(screen.queryByText("99+")).toBeNull();
    });
});
