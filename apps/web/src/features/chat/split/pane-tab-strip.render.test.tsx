// @vitest-environment jsdom

/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) is what these tests assert */

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import type { FC } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import PaneTabStrip from "./pane-tab-strip";
import type { SplitPane } from "./split-layout";
import type { TabInfo } from "./tab-info";
import { createPendingRoute, focusSurvivingPane, useFocusAfterTabClose } from "./tab-strip-focus";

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
const CLOSE_TAB = /^Close tab \d+ of \d+: /u;
const CLOSE_PANE = /^Close pane/u;
const FLAKY = /Fix the flaky test/u;

const Strip: FC<{ canClosePane?: boolean; handlers: ReturnType<typeof handlers>; pane?: SplitPane }> = ({
    canClosePane = true,
    handlers: given,
    pane = PANE,
}) => <PaneTabStrip canClosePane={canClosePane} info={INFO} isFocused pane={pane} paneKey="p" panelId="panel" {...given} />;

/** The pane without the tab; the active one stays on its own chat, or the nearest. */
const withoutTab = (pane: SplitPane, tab: number): SplitPane => {
    const tabs = pane.tabs.filter((_, at) => at !== tab);

    return { active: Math.min(pane.active, tabs.length - 1), tabs };
};

/** A ResizeObserver that keeps its callbacks, so a test can say the strip was resized. */
class CapturingObserver {
    static readonly callbacks: (() => void)[] = [];

    disconnect = vi.fn();

    observe = vi.fn();

    unobserve = vi.fn();

    constructor(callback: () => void) {
        CapturingObserver.callbacks.push(callback);
    }
}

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

    it("hands out an element for the focused pane's chat actions, so the strip is the pane's header", () => {
        const actionsSlotRef = vi.fn();

        render(<PaneTabStrip actionsSlotRef={actionsSlotRef} canClosePane info={INFO} isFocused pane={PANE} paneKey="p" panelId="panel" {...handlers()} />);

        expect(actionsSlotRef).toHaveBeenCalledWith(expect.any(HTMLDivElement));
    });

    it("keeps every tab at least 96px and at most 220px wide, in a strip that scrolls sideways instead of wrapping", () => {
        render(<Strip handlers={handlers()} />);

        for (const tab of screen.getAllByRole("tab")) {
            const box = tab.parentElement as HTMLElement;

            expect(box.className).toContain("min-w-24");
            expect(box.className).toContain("max-w-[220px]");
            expect(box.className).toContain("shrink-0");
        }

        const list = document.querySelector("[data-tab-list]") as HTMLElement;

        expect(list.className).toContain("overflow-x-auto");
        expect(list.className).not.toContain("flex-wrap");
    });

    it("marks the active tab with its filled pill alone: no second indicator", () => {
        render(<Strip handlers={handlers()} />);
        const active = (screen.getAllByRole("tab", { selected: true })[0] as HTMLElement).parentElement as HTMLElement;

        expect(active.className).toContain("bg-card");
        expect(active.className).not.toContain("after:");
    });

    it("centres the tabs in a row as tall as the page header, so nothing touches the top edge", () => {
        render(<Strip handlers={handlers()} />);
        const strip = document.querySelector("[data-pane-strip]") as HTMLElement;

        expect(strip.className).toContain("h-(--header-height)");
        expect(strip.className).toContain("items-center");
        expect(strip.className).toContain("py-1");
    });

    it("links every tab to the panel, and marks only the displayed chat selected", () => {
        render(<Strip handlers={handlers()} />);

        expect(screen.getAllByRole("tab").map((tab) => tab.getAttribute("aria-controls"))).toEqual(["panel", "panel", "panel", "panel"]);
        expect(screen.getAllByRole("tab", { selected: true })).toHaveLength(1);
    });

    it("activates the tab that is clicked", async () => {
        const given = handlers();

        render(<Strip handlers={given} />);
        await userEvent.setup().click(screen.getByRole("tab", { name: "Plan the launch" }));

        expect(given.onActivateTab).toHaveBeenCalledWith(0, false);
    });

    it("tells a keyboard activation (Enter) from a pointer one", async () => {
        const given = handlers();
        const user = userEvent.setup();

        render(<Strip handlers={given} />);
        screen.getByRole("tab", { name: "Plan the launch" }).focus();
        await user.keyboard("{Enter}");

        expect(given.onActivateTab).toHaveBeenLastCalledWith(0, true);
    });

    it("closes a tab with its close button, which names the chat, and with a middle click", async () => {
        const given = handlers();

        render(<Strip handlers={given} />);
        await userEvent.setup().click(screen.getByLabelText("Close tab 1 of 4: Plan the launch"));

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

    it("leaves a chord to its own handler: Ctrl or Alt with an arrow does not move focus", async () => {
        const user = userEvent.setup();

        render(<Strip handlers={handlers()} />);
        screen.getByRole("tab", { name: FLAKY }).focus();
        await user.keyboard("{Control>}{Alt>}{ArrowRight}{/Alt}{/Control}");

        expect(document.activeElement).toBe(screen.getByRole("tab", { name: FLAKY }));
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

    describe("focus after a close", () => {
        /** Two panes as the view renders them: a pane's strip is keyed by its active chat, so closing the active tab remounts it. */
        const Panes: FC = () => {
            const [panes, setPanes] = useState<SplitPane[]>([
                { active: 0, tabs: ["a", "b", "c"] },
                { active: 0, tabs: ["d", "e"] },
            ]);
            const { remember, rememberTab } = useFocusAfterTabClose({ focus: 0, panes, sizes: {} });

            return (
                <>
                    <textarea aria-label="Composer" />
                    {panes.map((pane, paneIndex) => (
                        <PaneTabStrip
                            canClosePane
                            info={INFO}
                            isFocused={paneIndex === 0}
                            key={pane.tabs[pane.active]}
                            onActivateTab={(tab, viaKeyboard) => {
                                if (viaKeyboard) {
                                    rememberTab(pane.tabs[tab] as string);
                                }

                                setPanes((current) => current.map((candidate, i) => (i === paneIndex ? { ...candidate, active: tab } : candidate)));
                            }}
                            onClosePane={vi.fn()}
                            onCloseTab={(tab) => {
                                remember({ focus: 0, panes, sizes: {} }, paneIndex, tab);
                                setPanes((current) => current.map((candidate, i) => (i === paneIndex ? withoutTab(candidate, tab) : candidate)));
                            }}
                            onFocusComposer={vi.fn()}
                            onNewChat={vi.fn()}
                            pane={pane}
                            paneKey={`p${paneIndex}`}
                            panelId={`panel${paneIndex}`}
                        />
                    ))}
                </>
            );
        };

        it.each([
            ["Delete", async (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Delete}")],
            ["the close button", async (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByLabelText("Close tab 1 of 3: Plan the launch"))],
            [
                "a middle click",
                async () => fireEvent(screen.getByRole("tab", { name: "Plan the launch" }), new MouseEvent("auxclick", { bubbles: true, button: 1 })),
            ],
        ])("moves to the neighbouring tab of the focused pane after %s", async (_name, close) => {
            const user = userEvent.setup();

            render(<Panes />);
            screen.getByRole("tab", { name: "Plan the launch" }).focus();
            await close(user);

            expect(document.activeElement).toBe(screen.getByRole("tab", { name: FLAKY }));
        });

        it("keeps focus on the tab that becomes active after Enter, in the strip it is remounted into", async () => {
            const user = userEvent.setup();

            render(<Panes />);
            screen.getByRole("tab", { name: "Plan the launch" }).focus();
            await user.keyboard("{ArrowRight}");
            await user.keyboard("{Enter}");

            await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tab", { name: FLAKY })));
            expect(screen.getByRole("tab", { name: FLAKY }).getAttribute("aria-selected")).toBe("true");
        });

        it("leaves focus in the composer when a tab is closed with a middle click from there", async () => {
            render(<Panes />);
            screen.getByRole("textbox", { name: "Composer" }).focus();
            fireEvent(screen.getByRole("tab", { name: "Plan the launch" }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));

            await waitFor(() => expect(screen.queryByRole("tab", { name: "Plan the launch" })).toBeNull());
            expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Composer" }));
        });

        it("moves to the next tab after the active tab of a pane that is not focused is closed (its strip remounts)", async () => {
            render(<Panes />);
            screen.getByRole("tab", { name: "Weekly update #dddd" }).focus();
            fireEvent(screen.getByRole("tab", { name: "Weekly update #dddd" }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));

            await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Chat" })));
        });

        it("moves to the previous tab when the last one is closed, in a pane that is not focused", async () => {
            render(<Panes />);
            screen.getByRole("tab", { name: "Chat" }).focus();
            fireEvent(screen.getByRole("tab", { name: "Chat" }), new MouseEvent("auxclick", { bubbles: true, button: 1 }));

            await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Weekly update #dddd" })));
        });
    });

    it("keeps the keyboard-focused tab in view on resize, not the selected one", () => {
        vi.stubGlobal("ResizeObserver", CapturingObserver);
        render(<Strip handlers={handlers()} />);

        const strip = screen.getByRole("tablist").parentElement as HTMLElement;
        const focusedTab = screen.getByRole("tab", { name: "Plan the launch" });
        const selected = screen.getByRole("tab", { selected: true }).parentElement as HTMLElement;
        let scrollLeft = 0;

        Object.defineProperty(strip, "scrollLeft", {
            configurable: true,
            get: () => scrollLeft,
            set: (value: number) => {
                scrollLeft = value;
            },
        });
        strip.getBoundingClientRect = () => ({ left: 100, right: 200 }) as DOMRect;
        selected.getBoundingClientRect = () => ({ left: 400, right: 520 }) as DOMRect;
        (focusedTab.parentElement as HTMLElement).getBoundingClientRect = () => ({ left: 20, right: 140 }) as DOMRect;
        focusedTab.focus();
        CapturingObserver.callbacks.at(-1)?.();

        // The focused tab sticks out on the left by 80: that is what is scrolled to, not the selected one on the right.
        expect(scrollLeft).toBe(-80);
    });

    it("focuses the surviving pane's active tab after a pane's last tab is closed from the strip, its focus button otherwise", () => {
        render(
            <>
                <section>
                    <button data-pane-focus="" type="button">
                        Focus pane
                    </button>
                    <button aria-selected="true" role="tab" type="button">
                        Survivor
                    </button>
                </section>
            </>,
        );

        const pane = screen.getByRole("tab", { name: "Survivor" }).parentElement as HTMLElement;

        focusSurvivingPane(pane, true);
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Survivor" }));

        focusSurvivingPane(pane, false);
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Focus pane" }));
    });

    it("keeps the last navigation asked for: an older one ending never clears a newer one", async () => {
        const route = createPendingRoute();
        let finishFirst: () => void = () => {};
        // `Promise.withResolvers` is not in this project's lib.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const first = new Promise<void>((resolve) => {
            finishFirst = resolve;
        });

        route.request("b", () => first);
        expect(route.target("a")).toBe("b");

        route.request("a", () => new Promise(() => {}));
        finishFirst();
        await first;
        await Promise.resolve();

        // Going back to A is still pending: selecting B again must navigate, not be skipped against a route that has not moved.
        expect(route.target("a")).toBe("a");
        expect(route.target("b")).toBe("a");

        route.committed("a");
        expect(route.target("a")).toBe("a");
    });

    it("brings the selected tab back into view when the strip is resized", () => {
        vi.stubGlobal("ResizeObserver", CapturingObserver);
        render(<Strip handlers={handlers()} />);

        const strip = screen.getByRole("tablist").parentElement as HTMLElement;
        const selected = screen.getByRole("tab", { selected: true }).parentElement as HTMLElement;
        let scrollLeft = 0;

        Object.defineProperty(strip, "scrollLeft", {
            configurable: true,
            get: () => scrollLeft,
            set: (value: number) => {
                scrollLeft = value;
            },
        });
        strip.getBoundingClientRect = () => ({ left: 0, right: 100 }) as DOMRect;
        selected.getBoundingClientRect = () => ({ left: 130, right: 250 }) as DOMRect;
        CapturingObserver.callbacks.at(-1)?.();

        expect(scrollLeft).toBe(150);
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

    it("gives the close buttons of two tabs with the same title different names", () => {
        render(<Strip handlers={handlers()} />);

        expect(screen.getByLabelText("Close tab 3 of 4: Weekly update")).toBeTruthy();
        expect(screen.getByLabelText("Close tab 4 of 4: Weekly update")).toBeTruthy();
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
