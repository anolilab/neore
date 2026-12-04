// @vitest-environment jsdom

/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) is what these tests assert */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { FC } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import PaneTabStrip from "./pane-tab-strip";
import type { SplitPane } from "./split-layout";
import type { TabInfo } from "./tab-info";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

const INFO: Record<string, TabInfo> = {
    a: { title: "Plan the launch" },
    b: { status: "running", title: "Fix the flaky test" },
    c: { suffix: "#cccc", title: "Weekly update" },
    d: { suffix: "#dddd", title: "Weekly update" },
};

const handlers = () => {
    return {
        onActivateTab: vi.fn(),
        onClosePane: vi.fn(),
        onCloseTab: vi.fn(),
        onFocusComposer: vi.fn(),
        onNewChat: vi.fn(),
    };
};

/** What the menu's positioning asks of the browser; jsdom has none. */
function ResizeObserverStub() {
    return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
}

const PANE: SplitPane = { active: 1, tabs: ["a", "b", "c", "d"] };
const CLOSE_TAB = /^Close tab: /u;
const CLOSE_PANE = /^Close pane/u;
const FLAKY = /Fix the flaky test/u;

const Strip: FC<{ canClosePane?: boolean; handlers: ReturnType<typeof handlers>; pane?: SplitPane }> = ({
    canClosePane = true,
    handlers: given,
    pane = PANE,
}) => <PaneTabStrip canClosePane={canClosePane} info={INFO} isFocused pane={pane} paneKey="p" panelId="panel" {...given} />;

describe(PaneTabStrip, () => {
    beforeEach(() => {
        vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("lists the tabs with the active one selected, a status, and a suffix only where titles collide", () => {
        render(<Strip handlers={handlers()} />);

        const tabs = screen.getAllByRole("tab");

        expect(tabs).toHaveLength(4);
        expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "true", "false", "false"]);
        expect(tabs.map((tab) => tab.getAttribute("tabindex"))).toEqual(["-1", "0", "-1", "-1"]);
        expect(within(tabs[1] as HTMLElement).getByText("Streaming")).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Weekly update #cccc" })).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Plan the launch" })).toBeTruthy();
        expect(screen.getByRole("tab", { name: FLAKY }).getAttribute("aria-controls")).toBe("panel");
    });

    it("activates the tab that is clicked", async () => {
        const given = handlers();

        render(<Strip handlers={given} />);
        await userEvent.setup().click(screen.getByRole("tab", { name: "Plan the launch" }));

        expect(given.onActivateTab).toHaveBeenCalledWith(0);
    });

    it("closes a tab with its close button, which names the chat, and with a middle click", async () => {
        const given = handlers();

        render(<Strip handlers={given} />);
        await userEvent.setup().click(screen.getByLabelText("Close tab: Plan the launch"));

        expect(given.onCloseTab).toHaveBeenLastCalledWith(0);

        fireEvent(screen.getByRole("tab", { name: FLAKY }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));

        expect(given.onCloseTab).toHaveBeenLastCalledWith(1);
        expect(given.onActivateTab).not.toHaveBeenCalled();
    });

    it("moves focus between tabs with the arrow keys without activating, and closes with Delete", async () => {
        const given = handlers();
        const user = userEvent.setup();

        render(<Strip handlers={given} />);
        screen.getByRole("tab", { name: FLAKY }).focus();

        await user.keyboard("{ArrowRight}");
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Weekly update #cccc" }));

        await user.keyboard("{End}");
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Weekly update #dddd" }));

        await user.keyboard("{ArrowRight}");
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Plan the launch" }));

        await user.keyboard("{ArrowLeft}");
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Weekly update #dddd" }));
        expect(given.onActivateTab).not.toHaveBeenCalled();

        await user.keyboard("{Delete}");
        expect(given.onCloseTab).toHaveBeenCalledWith(3);
    });

    it("lists every tab in the overflow menu and activates the one picked", async () => {
        const given = handlers();
        const user = userEvent.setup();

        render(<Strip handlers={given} />);
        await user.click(screen.getByRole("button", { name: "All chats in this pane" }));

        const items = await screen.findAllByRole("menuitem");

        expect(items.map((item) => item.textContent)).toEqual(["Plan the launch", "Fix the flaky test", "Weekly update #cccc", "Weekly update #dddd"]);

        await user.click(items[3] as HTMLElement);

        expect(given.onActivateTab).toHaveBeenCalledWith(3);
    });

    it("opens a new chat from the plus button", async () => {
        const given = handlers();

        render(<Strip handlers={given} />);
        await userEvent.setup().click(screen.getByRole("button", { name: "New chat: opens the new-chat view, and the chat becomes a tab once sent" }));

        expect(given.onNewChat).toHaveBeenCalledTimes(1);
    });

    it("moves focus to the tab that takes the closed one's place, or the previous when it was last", async () => {
        const user = userEvent.setup();
        const Stateful: FC = () => {
            const [tabs, setTabs] = useState(["a", "b", "c"]);

            return (
                <PaneTabStrip
                    canClosePane
                    info={INFO}
                    isFocused
                    onActivateTab={vi.fn()}
                    onClosePane={vi.fn()}
                    onCloseTab={(index) => setTabs((current) => current.filter((_, i) => i !== index))}
                    onFocusComposer={vi.fn()}
                    onNewChat={vi.fn()}
                    pane={{ active: 0, tabs }}
                    paneKey="p"
                    panelId="panel"
                />
            );
        };

        render(<Stateful />);
        screen.getByRole("tab", { name: "Plan the launch" }).focus();

        await user.keyboard("{Delete}");
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: FLAKY }));

        screen.getByRole("tab", { name: "Weekly update #cccc" }).focus();
        await user.keyboard("{Delete}");
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: FLAKY }));
    });

    it("says in words that a chat is waiting for approval or an answer", () => {
        const given = handlers();

        render(
            <PaneTabStrip
                canClosePane
                info={{ a: { status: "approval", title: "One" }, b: { status: "question", title: "Two" } }}
                isFocused
                pane={{ active: 0, tabs: ["a", "b"] }}
                paneKey="p"
                panelId="panel"
                {...given}
            />,
        );

        const described = (name: string): string | null | undefined =>
            document.querySelector(`[id="${CSS.escape(screen.getByRole("tab", { name }).getAttribute("aria-describedby") ?? "")}"]`)?.textContent;

        expect(described("One")).toBe("Waiting for your approval");
        expect(described("Two")).toBe("Waiting for your answer");
    });

    it("names every close button, and offers none on the only tab of the only pane", () => {
        const given = handlers();
        const { rerender } = render(<Strip handlers={given} />);

        expect(screen.getAllByRole("button", { name: CLOSE_TAB })).toHaveLength(4);

        rerender(<Strip canClosePane={false} handlers={given} pane={{ active: 0, tabs: ["a"] }} />);

        expect(screen.queryByRole("button", { name: CLOSE_TAB })).toBeNull();
    });

    it("keeps the pane's focus and close buttons, and drops close for the only pane", async () => {
        const given = handlers();
        const user = userEvent.setup();
        const { rerender } = render(<Strip handlers={given} />);

        await user.click(screen.getByRole("button", { name: "Focus chat: Fix the flaky test" }));
        await user.click(screen.getByRole("button", { name: "Close pane: Fix the flaky test" }));

        expect(given.onFocusComposer).toHaveBeenCalledTimes(1);
        expect(given.onClosePane).toHaveBeenCalledTimes(1);

        rerender(<Strip canClosePane={false} handlers={given} />);

        expect(screen.queryByRole("button", { name: CLOSE_PANE })).toBeNull();
    });
});
