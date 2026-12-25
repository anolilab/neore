// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";

import { buildPreviewSrcdoc, PREVIEW_MESSAGE_SOURCE, withPreviewTheme } from "./preview-srcdoc";
import { onPreviewThemeChange, previewThemeCss, readPreviewTheme } from "./preview-theme";

describe("previewThemeCss", () => {
    it("names each colour for the page, and leaves out a value that is not one", () => {
        const css = previewThemeCss({
            colors: { background: " #16181b ", border: "rgb(214 224 255 / 8%)", card: "red}</style><script>", foreground: "", unknown: "#fff" },
            scheme: "dark",
        });

        expect(css).toBe(":root{--neore-color-scheme:dark;--neore-background:#16181b;--neore-border:rgb(214 224 255 / 8%)}");
    });
});

describe("readPreviewTheme", () => {
    it("reads the look the app has now, and hears of a change", async () => {
        const root = document.createElement("div");

        document.body.appendChild(root);
        root.style.setProperty("--background", "#f0efeb");

        const changed = vi.fn();
        const stop = onPreviewThemeChange(changed, root);

        expect(readPreviewTheme(root)).toMatchObject({ colors: { background: "#f0efeb" }, scheme: "light" });

        root.classList.add("dark");
        await vi.waitFor(() => expect(changed).toHaveBeenCalled());
        expect(readPreviewTheme(root).scheme).toBe("dark");
        stop();
    });
});

describe("the theme in the page", () => {
    const html = buildPreviewSrcdoc("<p>$& x</p>", "html");
    const themed = withPreviewTheme(html, ":root{--neore-background:#111}");

    it("is there before the page's own markup, which stays as written", () => {
        const page = new DOMParser().parseFromString(themed, "text/html");

        expect(page.querySelector("#neore-theme")?.textContent).toBe(":root{--neore-background:#111}");
        expect(themed.endsWith("<p>$& x</p>")).toBe(true);
    });

    it("is replaced by a message from the app, and by nobody else", () => {
        const page = new DOMParser().parseFromString(themed, "text/html");
        const listeners: ((event: unknown) => void)[] = [];
        const parent = { postMessage: () => {} };
        const frame = {
            addEventListener: (type: string, listener: (event: unknown) => void) => {
                if (type === "message") {
                    listeners.push(listener);
                }
            },
            console: { error: () => {}, warn: () => {} },
        };

        // eslint-disable-next-line sonarjs/code-eval -- the bridge is a script for another window; it is run here against fakes
        new Function("window", "parent", "console", "addEventListener", "document", page.querySelector("script")?.textContent ?? "")(
            frame,
            parent,
            frame.console,
            frame.addEventListener,
            page,
        );

        const send = (source: unknown, css: string): void => {
            for (const listener of listeners) {
                listener({ data: { css, source: PREVIEW_MESSAGE_SOURCE, type: "theme" }, source });
            }
        };

        send({}, ":root{--neore-background:red}");
        expect(page.querySelector("#neore-theme")?.textContent).toBe(":root{--neore-background:#111}");

        send(parent, ":root{--neore-background:#eee}");
        expect(page.querySelector("#neore-theme")?.textContent).toBe(":root{--neore-background:#eee}");
    });
});
