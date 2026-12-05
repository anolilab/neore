// @vitest-environment jsdom

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { useSplitLayoutStore } from "./split-layout-store";
import { useTabShortcuts } from "./use-tab-shortcuts";

const platform = vi.hoisted(() => {
    return { modifier: "ctrl" };
});

vi.mock("@neore/ui/utils/keyboard-shortcuts", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@neore/ui/utils/keyboard-shortcuts")>()), getPlatformModifierForEvents: () => platform.modifier };
});

const press = (code: string, key: string): void => {
    document.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, bubbles: true, code, ctrlKey: true, key }));
};

describe(useTabShortcuts, () => {
    beforeEach(() => {
        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ["a", "b", "c"] }], sizes: {} } });
    });

    afterEach(() => {
        useUIStateStore.setState({ keyboardShortcuts: defaultKeyboardShortcuts });
        platform.modifier = "ctrl";
        cleanup();
        document.body.replaceChildren();
    });

    const mount = () => {
        const handlers = { cancel: vi.fn(), closeTab: vi.fn(), rememberTab: vi.fn(), runTabAction: vi.fn() };

        renderHook(() => useTabShortcuts(handlers));

        return handlers;
    };

    it("switches with the chord from a focused strip tab, twice in a row, keeping focus on the tab it goes to", () => {
        document.body.innerHTML = '<div data-pane-strip=""><button role="tab">A</button></div>';
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what the hook reads
        document.querySelector<HTMLElement>("[role=tab]")?.focus();

        const handlers = mount();

        press("Digit2", "2");
        press("Digit3", "3");

        expect(handlers.runTabAction.mock.calls).toEqual([[{ pane: 0, tab: 1, type: "activateTab" }], [{ pane: 0, tab: 2, type: "activateTab" }]]);
        expect(handlers.rememberTab.mock.calls).toEqual([["b"], ["c"]]);
    });

    it("cancels the remembered focus when the shortcut changed nothing, and keeps it when it did", () => {
        document.body.innerHTML = '<div data-pane-strip=""><button role="tab">A</button></div>';
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what the hook reads
        document.querySelector<HTMLElement>("[role=tab]")?.focus();

        const handlers = mount();

        // The mocked action leaves the layout as it is: jumping to the tab that is already active.
        press("Digit1", "1");
        expect(handlers.cancel).toHaveBeenCalledTimes(1);

        handlers.runTabAction.mockImplementation((action: { tab: number }) => {
            useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: action.tab, tabs: ["a", "b", "c"] }], sizes: {} } });
        });
        press("Digit2", "2");

        expect(handlers.cancel).toHaveBeenCalledTimes(1);
    });

    it("closes through the one close the strip uses, so a pane's last tab hands focus on as the strip's close does", () => {
        const handlers = mount();

        press("KeyW", "w");

        expect(handlers.closeTab).toHaveBeenCalledWith(0, 0);
        expect(handlers.runTabAction).not.toHaveBeenCalled();
    });

    it("works with no saved binding on the chord, and yields to a saved binding on it, whichever listener was added first", () => {
        const handlers = mount();

        press("KeyW", "w");
        expect(handlers.closeTab).toHaveBeenCalledTimes(1);

        // The manager's listener, registered after ours, would also run for this chord: the saved binding must win without relying on order.
        useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, archiveThread: "ctrl+alt+w" } });
        press("KeyW", "w");

        expect(handlers.closeTab).toHaveBeenCalledTimes(1);
    });

    it("yields to a saved binding on PageDown, stored in lowercase", () => {
        const handlers = mount();

        useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, nextItem: "ctrl+alt+pagedown" } });
        press("PageDown", "PageDown");

        expect(handlers.runTabAction).not.toHaveBeenCalled();
    });

    it("yields to a saved Control and Option letter on a Mac, where Option rewrites the key", () => {
        platform.modifier = "cmd";

        const handlers = mount();

        useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, archiveThread: "control+alt+w" } });
        press("KeyW", "∑");

        expect(handlers.closeTab).not.toHaveBeenCalled();
    });

    it("acts on the pane whose strip the key was pressed in, and moves the layout's focus there", () => {
        useSplitLayoutStore.setState({
            layout: {
                focus: 0,
                panes: [
                    { active: 0, tabs: ["a", "b"] },
                    { active: 0, tabs: ["d", "e", "f"] },
                ],
                sizes: {},
            },
        });
        document.body.innerHTML = '<section data-pane-thread-id="d"><div data-pane-strip=""><button role="tab">D</button></div></section>';

        const handlers = mount();

        screen
            .getByRole("tab", { name: "D" })
            .dispatchEvent(new KeyboardEvent("keydown", { altKey: true, bubbles: true, code: "Digit3", ctrlKey: true, key: "3" }));

        expect(handlers.runTabAction).toHaveBeenCalledWith({ pane: 1, tab: 2, type: "activateTab" });
        expect(useSplitLayoutStore.getState().layout.focus).toBe(1);
    });

    it("steps to the next tab with Ctrl+Alt+PageDown, and does not take over focus from outside the strip", () => {
        const handlers = mount();

        press("PageDown", "PageDown");

        expect(handlers.runTabAction).toHaveBeenCalledWith({ pane: 0, tab: 1, type: "activateTab" });
        expect(handlers.rememberTab).not.toHaveBeenCalled();
    });

    it("still fires while a closed popover is kept mounted in the page, as the chat header's is", () => {
        document.body.innerHTML = '<div role="dialog" data-closed=""></div>';

        const handlers = mount();

        press("Digit2", "2");

        expect(handlers.runTabAction).toHaveBeenCalledTimes(1);
    });
});
