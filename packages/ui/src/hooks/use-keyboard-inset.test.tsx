// @vitest-environment jsdom

/** A phone's on-screen keyboard covers the foot of the window: how much of it, and that the box being typed in comes back into view. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useKeyboardInset from "./use-keyboard-inset";

const view = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });

const Probe = ({ active }: { active: boolean }) => <input data-inset={useKeyboardInset(active)} />;

const render = (active: boolean) => {
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.append(container);
    act(() => root.render(<Probe active={active} />));

    const box = container.querySelector("input") as HTMLInputElement;

    return {
        box,
        inset: () => Number(box.dataset["inset"]),
        remove: () => {
            act(() => root.unmount());
            container.remove();
        },
        show: (next: Partial<{ height: number; offsetTop: number; scale: number }>) => {
            Object.assign(view, next);
            act(() => {
                view.dispatchEvent(new Event("resize"));
            });
        },
    };
};

describe("useKeyboardInset", () => {
    beforeEach(() => {
        Object.assign(view, { height: 800, offsetTop: 0, scale: 1 });
        vi.stubGlobal("innerHeight", 800);
        vi.stubGlobal("visualViewport", view);
    });

    afterEach(() => vi.unstubAllGlobals());

    it("is what the keyboard covers, and brings the focused box into view", () => {
        const probe = render(true);

        expect(probe.inset()).toBe(0);

        probe.box.scrollIntoView = vi.fn();
        probe.box.focus();
        probe.show({ height: 460 });

        expect(probe.inset()).toBe(340);
        expect(probe.box.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

        // The browser moved the visible part down by itself: less is left to make room for.
        probe.show({ offsetTop: 100 });

        expect(probe.inset()).toBe(240);

        probe.show({ height: 800, offsetTop: 0 });

        expect(probe.inset()).toBe(0);

        probe.remove();
    });

    it("takes a pinched page for no keyboard, and measures nothing while it is off", () => {
        const on = render(true);

        on.show({ height: 400, scale: 2 });

        expect(on.inset()).toBe(0);

        on.remove();
        Object.assign(view, { height: 460, scale: 1 });

        const off = render(false);

        expect(off.inset()).toBe(0);

        off.remove();
    });
});
