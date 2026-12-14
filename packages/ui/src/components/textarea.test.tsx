// @vitest-environment jsdom

/**
 * A `resize-*` class passed to Textarea lands on its wrapper (the className goes there), so the textarea inside has to follow the wrapper:
 * a `resize-none` that stayed on the wrapper left the native resize grip on the field.
 */
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

// eslint-disable-next-line no-restricted-syntax -- vi.mock is hoisted; there is nothing to inject into
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});

const { Textarea } = await import("./textarea");

const mounted: HTMLElement[] = [];

afterEach(() => {
    for (const container of mounted) {
        container.remove();
    }

    mounted.length = 0;
});

const render = (element: ReactNode) => {
    const container = document.createElement("div");

    document.body.append(container);
    mounted.push(container);
    act(() => {
        createRoot(container).render(element);
    });

    return { container };
};

const parts = (container: HTMLElement) => {
    const field = container.querySelector("textarea");
    const wrapper = field?.parentElement;

    if (!(field && wrapper)) {
        throw new Error("Textarea did not render a textarea in its wrapper");
    }

    return { field, wrapper };
};

describe("Textarea resizing", () => {
    it("resizes vertically by default, on the wrapper, and the textarea follows it", () => {
        const { field, wrapper } = parts(render(<Textarea />).container);

        expect(wrapper.classList.contains("resize-y")).toBe(true);
        expect(field.classList.contains("resize-[inherit]") || field.className.includes("[resize:inherit]")).toBe(true);
    });

    it("takes a caller's resize class in place of the default", () => {
        const { field, wrapper } = parts(render(<Textarea className="resize-none" />).container);

        expect(wrapper.classList.contains("resize-none")).toBe(true);
        expect(wrapper.classList.contains("resize-y")).toBe(false);
        expect(field.className.includes("[resize:inherit]")).toBe(true);
    });

    it("keeps an expandable one fixed: it opens a dialog instead of resizing", () => {
        const { field } = parts(render(<Textarea expandable />).container);

        expect(field.classList.contains("resize-none")).toBe(true);
        expect(field.className.includes("[resize:inherit]")).toBe(false);
    });
});
