import { describe, expect, it } from "vitest";

import { buildPreviewSrcdoc, escapeHtmlAttribute, getPreviewLanguage, isPreviewMessage, PREVIEW_CSP, PREVIEW_MESSAGE_SOURCE } from "./preview-srcdoc";

const IMG_SRC_ANY_HTTPS = /img-src[^;]*https:(?!\/\/)/u;

const parse = (html: string): Document => new DOMParser().parseFromString(html, "text/html");

describe(getPreviewLanguage, () => {
    it("maps html, htm and svg case-insensitively", () => {
        expect(getPreviewLanguage("HTML")).toBe("html");
        expect(getPreviewLanguage("htm")).toBe("html");
        expect(getPreviewLanguage("svg")).toBe("svg");
    });

    it("has no preview for other languages", () => {
        expect(getPreviewLanguage("typescript")).toBeUndefined();
        expect(getPreviewLanguage(undefined)).toBeUndefined();
        expect(getPreviewLanguage(null)).toBeUndefined();
    });
});

describe(buildPreviewSrcdoc, () => {
    it("puts the CSP meta first, ahead of any artifact markup", () => {
        const srcdoc = buildPreviewSrcdoc('<html><head><script src="https://evil.example/x.js"></script></head><body>hi</body></html>', "html");
        const document = parse(srcdoc);
        const firstHeadChild = document.head.firstElementChild;

        expect(firstHeadChild?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
        expect(firstHeadChild?.getAttribute("content")).toBe(PREVIEW_CSP);
        expect(srcdoc.indexOf("Content-Security-Policy")).toBeLessThan(srcdoc.indexOf("evil.example"));
    });

    it("denies network, forms, frames and base rewrites by default", () => {
        expect(PREVIEW_CSP).toContain("default-src 'none'");
        expect(PREVIEW_CSP).toContain("connect-src 'none'");
        expect(PREVIEW_CSP).toContain("form-action 'none'");
        expect(PREVIEW_CSP).toContain("frame-src 'none'");
        expect(PREVIEW_CSP).toContain("base-uri 'none'");
        expect(PREVIEW_CSP).not.toMatch(IMG_SRC_ANY_HTTPS);
    });

    it("injects the base target and the console bridge before the artifact", () => {
        const srcdoc = buildPreviewSrcdoc("<p>body</p>", "html");
        const document = parse(srcdoc);

        expect(document.querySelector("base")?.getAttribute("target")).toBe("_blank");

        const bridge = document.head.querySelector("script");

        expect(bridge?.textContent).toContain(PREVIEW_MESSAGE_SOURCE);
        expect(bridge?.textContent).toContain("postMessage");
        expect(bridge?.textContent).toContain("unhandledrejection");
        expect(document.body.firstElementChild?.outerHTML).toBe("<p>body</p>");
    });

    it("gives the page neore.reply, which posts a reply message to the parent", () => {
        const bridge = parse(buildPreviewSrcdoc("<p>x</p>", "html")).head.querySelector("script")?.textContent ?? "";
        const posted: unknown[] = [];
        const targets: unknown[] = [];
        const postMessage = (message: unknown, target?: string): void => {
            posted.push(message);
            targets.push(target);
        };
        const frame = {
            addEventListener: () => undefined,
            console: { error: () => undefined, warn: () => undefined },
            neore: undefined as unknown,
            parent: { postMessage },
        };

        // Runs the bridge as the frame would, with the globals it reads standing in for the window.
        // eslint-disable-next-line sonarjs/code-eval -- the bridge is a script for another window; it is run here against fakes
        new Function("window", "parent", "console", "addEventListener", bridge)(frame, frame.parent, frame.console, frame.addEventListener);

        const { reply } = frame.neore as { reply: (text: unknown) => void };

        reply("Option B");
        reply(7);

        expect(posted).toStrictEqual([{ source: PREVIEW_MESSAGE_SOURCE, text: "Option B", type: "reply" }]);
        // The frame's own origin is opaque, so only "*" reaches the app window.
        expect(targets).toStrictEqual(["*"]);
    });

    it("gives no neore.reply to a page opened on its own, which has no parent to answer to", () => {
        const bridge = parse(buildPreviewSrcdoc("<p>x</p>", "html")).head.querySelector("script")?.textContent ?? "";
        const frame: Record<string, unknown> = { addEventListener: () => undefined, console: { error: () => undefined, warn: () => undefined } };

        // Its parent is itself, as in a top-level window.
        // eslint-disable-next-line sonarjs/code-eval -- the bridge is a script for another window; it is run here against fakes
        new Function("window", "parent", "console", "addEventListener", bridge)(frame, frame, frame.console, frame.addEventListener);

        expect(frame.neore).toBeUndefined();
    });

    it("leaves the artifact content untouched", () => {
        const content = '<script>console.log("</script>")</script><p>&amp;</p>';

        expect(buildPreviewSrcdoc(content, "html").endsWith(content)).toBe(true);
    });

    it("adds centring styles for svg only", () => {
        expect(buildPreviewSrcdoc("<svg></svg>", "svg")).toContain("place-items:center");
        expect(buildPreviewSrcdoc("<p></p>", "html")).not.toContain("place-items:center");
    });
});

describe(escapeHtmlAttribute, () => {
    it("escapes every character that can end or open markup", () => {
        expect(escapeHtmlAttribute(`"'<>&`)).toBe("&quot;&#39;&lt;&gt;&amp;");
    });
});

describe(isPreviewMessage, () => {
    it("accepts bridge messages", () => {
        expect(isPreviewMessage({ level: "error", message: "boom", source: PREVIEW_MESSAGE_SOURCE })).toBe(true);
    });

    it("rejects foreign or malformed payloads", () => {
        expect(isPreviewMessage({ level: "error", message: "boom", source: "other" })).toBe(false);
        expect(isPreviewMessage({ level: "info", message: "boom", source: PREVIEW_MESSAGE_SOURCE })).toBe(false);
        expect(isPreviewMessage({ level: "error", message: 1, source: PREVIEW_MESSAGE_SOURCE })).toBe(false);
        expect(isPreviewMessage("boom")).toBe(false);
        expect(isPreviewMessage(null)).toBe(false);
    });
});
