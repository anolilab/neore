// @vitest-environment jsdom

// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSplitLayoutStore } from "./split-layout-store";
import { useTabShortcuts } from "./use-tab-shortcuts";

vi.mock("@neore/ui/utils/keyboard-shortcuts", () => {
    return { getPlatformModifierForEvents: () => "ctrl" };
});

const press = (code: string, key: string): void => {
    document.dispatchEvent(new KeyboardEvent("keydown", { altKey: true, bubbles: true, code, ctrlKey: true, key }));
};

describe(useTabShortcuts, () => {
    beforeEach(() => {
        useSplitLayoutStore.setState({ layout: { focus: 0, panes: [{ active: 0, tabs: ["a", "b", "c"] }], sizes: {} } });
    });

    afterEach(() => {
        cleanup();
        document.body.replaceChildren();
    });

    const mount = () => {
        const handlers = { rememberClose: vi.fn(), rememberTab: vi.fn(), runTabAction: vi.fn() };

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
