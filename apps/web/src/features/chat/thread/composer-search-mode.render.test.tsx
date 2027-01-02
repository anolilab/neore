// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ComposerSearchMode from "./composer-search-mode";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

// The menu positions itself with `ResizeObserver`, which jsdom lacks and the shared setup stubs without a constructor.
// A constructor mock must be a `function`, not an arrow.
// eslint-disable-next-line prefer-arrow-callback -- the code under test calls it with `new`, which an arrow function cannot take
const StubResizeObserver = vi.fn(function ResizeObserverStub() {
    return { disconnect: vi.fn(), observe: vi.fn(), unobserve: vi.fn() };
});

describe("the search mode menu", () => {
    beforeEach(() => {
        vi.stubGlobal("ResizeObserver", StubResizeObserver);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("exposes exactly the active mode as checked, so a screen reader announces it", async () => {
        const user = userEvent.setup();

        const onModeChange = vi.fn();

        render(<ComposerSearchMode mode="academic" onModeChange={onModeChange} />);
        await user.click(screen.getByRole("button"));

        const options = await screen.findAllByRole("menuitemradio");
        const checked = options.filter((option) => option.getAttribute("aria-checked") === "true");

        expect(checked).toHaveLength(1);
        expect(checked[0]?.textContent).toContain("Academic");

        await user.click(options.find((option) => option.textContent?.includes("Web")) as HTMLElement);

        expect(onModeChange).toHaveBeenCalledWith("web");
    });
});
