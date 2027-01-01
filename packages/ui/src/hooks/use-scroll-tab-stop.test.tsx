// @vitest-environment jsdom

/** An area that scrolls and holds nothing to focus is a Tab stop; one that fits, or holds a control, is not. */
import type { ReactNode } from "react";
import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import useScrollTabStop from "./use-scroll-tab-stop";

/** What the browser calls once the size of something watched has changed. */
const sizes = { changed: () => {} };

const Area = ({ children }: { children?: ReactNode }) => {
    const area = useRef<HTMLDivElement>(null);

    useScrollTabStop(area);

    return (
        <div data-area="" ref={area}>
            {children}
        </div>
    );
};

const render = (children: ReactNode, contentHeight: number) => {
    const container = document.createElement("div");
    const root = createRoot(container);

    document.body.append(container);
    act(() => root.render(<Area>{children}</Area>));

    const area = container.querySelector("[data-area]") as HTMLElement;
    const size = (height: number) => {
        Object.defineProperties(area, {
            clientHeight: { configurable: true, value: 100 },
            scrollHeight: { configurable: true, value: height },
        });
        sizes.changed();
    };

    size(contentHeight);

    return {
        area,
        remove: () => {
            act(() => root.unmount());
            container.remove();
        },
        size,
    };
};

describe("useScrollTabStop", () => {
    beforeEach(() => {
        vi.stubGlobal(
            "ResizeObserver",
            class {
                public disconnect = vi.fn();

                public observe = vi.fn();

                public constructor(callback: () => void) {
                    sizes.changed = callback;
                }
            },
        );
    });

    afterEach(() => vi.unstubAllGlobals());

    it("is a stop while the content does not fit", () => {
        const text = render(<p>words</p>, 300);

        expect(text.area.tabIndex).toBe(0);

        text.size(80);

        expect(text.area.hasAttribute("tabindex")).toBe(false);

        text.remove();
    });

    it("is none where a control inside takes the focus", () => {
        const form = render(<button type="button">Save</button>, 300);

        expect(form.area.hasAttribute("tabindex")).toBe(false);

        form.remove();
    });
});
