// @vitest-environment jsdom

/** A phone's on-screen keyboard covers the foot of the window: how much of it, and that the box being typed in comes back into view. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useKeyboardInset from "./use-keyboard-inset";

const view = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });

const Probe = ({ active }: { active: boolean }) => {
    const inset = useKeyboardInset(active);

    return <input data-inset={inset && `${inset.top} ${inset.bottom}`} />;
};

const render = (active: boolean) => {
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.append(container);
    act(() => root.render(<Probe active={active} />));

    const box = container.querySelector("input") as HTMLInputElement;

    return {
        box,
        inset: () => box.dataset["inset"],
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
        vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
        vi.stubGlobal("visualViewport", view);
        // Not in jsdom, which has no layout.
        Element.prototype.scrollIntoView = vi.fn();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("ends above a keyboard that lies over the page, and brings the focused box into view", () => {
        const probe = render(true);

        expect(probe.inset()).toBeUndefined();

        probe.box.scrollIntoView = vi.fn();
        probe.box.focus();
        probe.show({ height: 460 });

        expect(probe.inset()).toBe("0 340");
        expect(probe.box.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

        probe.show({ height: 800 });

        expect(probe.inset()).toBeUndefined();

        probe.remove();
    });

    it("begins where the page is visible when the browser pushed it up, as Safari does", () => {
        const probe = render(true);

        // The numbers of an iPhone 17 Pro with iOS 26, in a page 714 high.
        vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(714);
        probe.show({ height: 377, offsetTop: 337 });

        expect(probe.inset()).toBe("337 0");

        probe.remove();
    });

    it("takes neither a pinched page nor the browser's own bars for a keyboard, and measures nothing while it is off", () => {
        const on = render(true);

        on.show({ height: 400, offsetTop: 200, scale: 2 });

        expect(on.inset()).toBeUndefined();

        on.show({ height: 740, offsetTop: 0, scale: 1 });

        expect(on.inset()).toBeUndefined();

        on.remove();
        Object.assign(view, { height: 460 });

        const off = render(false);

        expect(off.inset()).toBeUndefined();

        off.remove();
    });
});
