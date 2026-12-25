// @vitest-environment jsdom

/** The preview page gets the app's colours when it renders, and the new ones when the theme changes, without a reload. */
import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PREVIEW_MESSAGE_SOURCE } from "../lib/preview-srcdoc";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/chat/components/tooltip-icon-button", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: () => {} };
});

const { default: CanvasCodePreview } = await import("./canvas-code-preview");

afterEach(() => {
    document.documentElement.className = "";
    document.documentElement.removeAttribute("style");
});

describe("the app's theme in the preview", () => {
    it("is in the document the frame renders, and follows a change in the same frame", async () => {
        document.documentElement.style.setProperty("--background", "#f0efeb");
        render(<CanvasCodePreview content="<p>x</p>" language="html" title="Answer" />);

        const frame = screen.getByTitle<HTMLIFrameElement>("Preview of Answer");
        const post = vi.spyOn(frame.contentWindow as Window, "postMessage").mockImplementation(() => {});

        act(() => {
            globalThis.dispatchEvent(new MessageEvent("message", { data: { source: PREVIEW_MESSAGE_SOURCE, type: "ready" }, source: frame.contentWindow }));
        });
        expect(post.mock.calls[0]?.[0]).toMatchObject({
            html: expect.stringContaining("--neore-color-scheme:light;--neore-background:#f0efeb"),
            type: "render",
        });

        document.documentElement.classList.add("dark");
        document.documentElement.style.setProperty("--background", "#16181b");

        await waitFor(() =>
            expect(post).toHaveBeenLastCalledWith(
                { css: ":root{--neore-color-scheme:dark;--neore-background:#16181b}", source: PREVIEW_MESSAGE_SOURCE, type: "theme" },
                "*",
            ),
        );
        expect(screen.getByTitle("Preview of Answer")).toBe(frame);
    });
});
