// @vitest-environment jsdom
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useExpiring } from "./use-expiring";

const Probe = () => {
    const [value, setValue] = useExpiring<string>(10_000);

    return (
        <div>
            <button data-id="first" onClick={() => setValue("first")} type="button">first</button>
            <button data-id="second" onClick={() => setValue("second")} type="button">second</button>
            <output>{value ?? "none"}</output>
        </div>
    );
};

const mounted: Root[] = [];

beforeEach(() => {
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
});

afterEach(() => {
    act(() => {
        for (const root of mounted) {
            root.unmount();
        }
    });
    mounted.length = 0;
    vi.useRealTimers();
});

const mount = () => {
    const container = document.createElement("div");
    const root = createRoot(container);

    mounted.push(root);
    act(() => {
        root.render(<Probe />);
    });

    const set = (id: "first" | "second") => {
        act(() => {
            container.querySelector<HTMLButtonElement>(`[data-id="${CSS.escape(id)}"]`)?.click();
        });
    };
    const shown = () => container.querySelector("output")?.textContent;

    return { set, shown };
};

const wait = (ms: number) => {
    act(() => {
        vi.advanceTimersByTime(ms);
    });
};

describe(useExpiring, () => {
    it("clears the value ten seconds after it was set, not before", () => {
        const { set, shown } = mount();

        set("first");
        wait(9999);

        expect(shown()).toBe("first");

        wait(1);

        expect(shown()).toBe("none");
    });

    it("starts the ten seconds again when the value is replaced", () => {
        const { set, shown } = mount();

        set("first");
        wait(6000);
        set("second");
        wait(6000);

        expect(shown()).toBe("second");

        wait(4000);

        expect(shown()).toBe("none");
    });

    it("leaves no timer behind when the screen goes away", () => {
        const { set } = mount();

        set("first");
        act(() => {
            for (const root of mounted) {
                root.unmount();
            }
        });
        mounted.length = 0;

        expect(vi.getTimerCount()).toBe(0);
    });
});
