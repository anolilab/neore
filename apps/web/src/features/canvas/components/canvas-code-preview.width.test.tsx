// @vitest-environment jsdom

/** The preview's own width: chosen from the preview's header, applied to the page without reloading it, and remembered. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/chat/components/tooltip-icon-button", () => {
    return { default: ({ children }: { children: unknown }) => <button type="button">{children as never}</button> };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: vi.fn() };
});

const { default: CanvasCodePreview } = await import("./canvas-code-preview");

const show = () => render(<CanvasCodePreview content="<p>Hi</p>" language="html" title="Page" />);
const frame = () => screen.getByTitle("Preview of Page");
const select = () => screen.getByRole("combobox", { name: "Preview width" });
const chosen = (name: string) => screen.queryByRole("option", { name, selected: true }) !== null;

afterEach(() => {
    globalThis.localStorage.clear();
});

describe("preview width", () => {
    it("fills the panel until a width is chosen, then resizes the same frame", async () => {
        const user = userEvent.setup();

        show();

        const before = frame();

        expect(before.parentElement?.style.width).toBe("");

        await user.selectOptions(select(), "phone");

        expect(frame()).toBe(before);
        expect(before.parentElement?.style.width).toBe("390px");
    });

    it("remembers the chosen width for the next preview", async () => {
        const user = userEvent.setup();

        const view = show();

        await user.selectOptions(select(), "tablet");
        view.unmount();
        show();

        expect(chosen("Tablet (768 px)")).toBe(true);
        expect(frame().parentElement?.style.width).toBe("768px");
    });

    it("ignores a stored value it does not know", () => {
        globalThis.localStorage.setItem("canvas-preview-width", "toString");
        show();

        expect(chosen("Fit panel")).toBe(true);
    });
});
