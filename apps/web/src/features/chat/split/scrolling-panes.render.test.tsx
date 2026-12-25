import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ScrollingPanes from "./scrolling-panes";
import type { SplitAction, SplitLayout } from "./split-layout";
import { nextLivePanes, useLivePanes } from "./use-live-panes";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const layoutOf = (count: number, focus = 0): SplitLayout => {
    return {
        focus,
        panes: Array.from({ length: count }, (_, index) => {
            return { active: 0, tabs: [`t${String(index)}`] };
        }),
        sizes: {},
    };
};

const INFO = { t0: { title: "Launch plan" }, t1: { status: "approval" as const, title: "Weekly update" } };
const scrolledTo = vi.fn();

beforeEach(() => {
    vi.stubGlobal("matchMedia", () => {
        return { addEventListener: vi.fn(), matches: false, removeEventListener: vi.fn() };
    });
    HTMLElement.prototype.scrollIntoView = scrolledTo;
});

afterEach(() => {
    scrolledTo.mockClear();
    vi.unstubAllGlobals();
});

const mount = (layout: SplitLayout) => {
    const dispatch = vi.fn<(action: SplitAction) => void>();
    const view = (shown: SplitLayout) => <ScrollingPanes dispatch={dispatch} info={INFO} layout={shown} renderPane={(id) => <p>{`chat ${id}`}</p>} />;
    const { rerender } = render(view(layout));

    return { dispatch, show: (next: SplitLayout) => rerender(view(next)) };
};

describe("scrolling panes", () => {
    it("names every pane in the overview, says which has the focus and which waits, and focuses the one picked", async () => {
        const { dispatch } = mount(layoutOf(3));
        const buttons = within(screen.getByRole("navigation", { name: "Overview of the open panes" })).getAllByRole("button");

        expect(buttons.map((button) => button.textContent)).toEqual(["Launch plan", "Weekly updateWaiting for your approval", "Chat"]);
        expect(buttons.map((button) => button.getAttribute("aria-current"))).toEqual(["true", null, null]);

        await userEvent.click(buttons[2] as HTMLElement);

        expect(dispatch).toHaveBeenCalledWith({ index: 2, type: "focus" });
    });

    it("shows a lone pane without an overview or an edge to drag", () => {
        mount(layoutOf(1));

        expect(screen.queryByRole("navigation")).toBeNull();
        expect(screen.queryByRole("slider")).toBeNull();
    });

    it("brings the focused pane into view when focus moves, and not when only a width changes", () => {
        const { show } = mount(layoutOf(3));

        scrolledTo.mockClear();
        show(layoutOf(3, 2));

        expect(scrolledTo.mock.contexts.map((shown) => (shown as HTMLElement).textContent)).toEqual(["chat t2"]);

        const wider = layoutOf(3, 2);

        show({ ...wider, panes: wider.panes.map((pane, index) => (index === 0 ? { ...pane, width: 800 } : pane)) });

        expect(scrolledTo).toHaveBeenCalledOnce();
    });

    it("changes one pane's width with the arrow keys, Home and End, and leaves chords alone", async () => {
        const { dispatch } = mount(layoutOf(2));
        const edge = screen.getByRole("slider", { name: "Width of pane 1" });

        edge.focus();

        for (const key of ["ArrowRight", "ArrowLeft", "Home", "End", "a"]) {
            await userEvent.keyboard(`{${key}}`);
        }

        await userEvent.keyboard("{Control>}{ArrowRight}{/Control}");

        expect(dispatch.mock.calls.map(([action]) => action)).toEqual(
            [600, 520, 360, 1600].map((width) => {
                return { index: 0, type: "setWidth", width };
            }),
        );
    });

    it("saves a dragged width once, when the drag ends, and drops it on Escape", async () => {
        const { dispatch } = mount(layoutOf(2));
        const edge = screen.getByRole("slider", { name: "Width of pane 1" });

        edge.setPointerCapture = vi.fn();
        // jsdom lays nothing out: the drag starts from a width of 0, so the pane is as wide as the pointer moved.
        fireEvent.pointerDown(edge, { button: 0, clientX: 0 });
        fireEvent.pointerMove(edge, { clientX: 500 });
        fireEvent.pointerMove(edge, { clientX: 640 });

        expect(edge.getAttribute("aria-valuenow")).toBe("640");
        expect(dispatch).not.toHaveBeenCalled();

        fireEvent.lostPointerCapture(edge);

        expect(dispatch.mock.calls).toEqual([[{ index: 0, type: "setWidth", width: 640 }]]);

        // In a right-to-left layout the pane's edge is on its left: moving left widens it.
        edge.style.direction = "rtl";
        fireEvent.pointerDown(edge, { button: 0, clientX: 0 });
        fireEvent.pointerMove(edge, { clientX: -700 });
        fireEvent.lostPointerCapture(edge);

        expect(dispatch).toHaveBeenLastCalledWith({ index: 0, type: "setWidth", width: 700 });

        fireEvent.pointerDown(edge, { button: 0, clientX: 0 });
        fireEvent.pointerMove(edge, { clientX: 900 });
        edge.focus();
        await userEvent.keyboard("{Escape}");
        fireEvent.lostPointerCapture(edge);

        expect(edge.getAttribute("aria-valuenow")).toBe("560");
        expect(dispatch).toHaveBeenCalledTimes(2);
    });
});

/** Prints the chats that are mounted: "a" has the focus, "e" has messages waiting. */
const Probe = ({ isEnabled }: { isEnabled: boolean }) => {
    const ids = ["a", "b", "c", "d", "e"];
    const isLive = useLivePanes(useRef(null), ids, { focused: "a", isBusy: (id) => id === "e", isEnabled, layoutKey: "" });

    return <output>{ids.filter((id) => isLive(id)).join(" ")}</output>;
};

describe("which chats stay mounted", () => {
    it("is those in view, then the last ones seen, up to four; never fewer than are in view", () => {
        const open = ["a", "b", "c", "d", "e", "f"];

        expect(nextLivePanes(["a", "b", "c", "d"], ["e"], open)).toEqual(["e", "a", "b", "c"]);
        expect(nextLivePanes(["a", "closed"], ["b"], open)).toEqual(["b", "a"]);
        expect(nextLivePanes([], ["a", "b", "c", "d", "e"], open)).toEqual(["a", "b", "c", "d", "e"]);
    });

    it("mounts the focused chat and a busy one at once, and the others once the strip rests at them", () => {
        let report: (id: string, isIntersecting: boolean) => void = () => {};

        vi.stubGlobal(
            "IntersectionObserver",
            class {
                public disconnect = vi.fn();

                public observe = vi.fn();

                public constructor(notify: (entries: unknown[]) => void) {
                    report = (id, isIntersecting) => notify([{ isIntersecting, target: { dataset: { paneThreadId: id } } }]);
                }
            },
        );

        const { rerender } = render(<Probe isEnabled />);

        expect(screen.getByRole("status").textContent).toBe("a e");

        act(() => report("b", true));

        expect(screen.getByRole("status").textContent).toBe("a b e");

        vi.useFakeTimers();
        // A pane the strip only scrolls past is not mounted: the one it comes to rest at is.
        act(() => {
            report("b", false);
            report("c", true);
            vi.advanceTimersByTime(100);
            report("c", false);
            report("d", true);
            vi.advanceTimersByTime(150);
        });
        vi.useRealTimers();

        expect(screen.getByRole("status").textContent).toBe("a b d e");

        rerender(<Probe isEnabled={false} />);

        expect(screen.getByRole("status").textContent).toBe("a b c d e");
    });
});
