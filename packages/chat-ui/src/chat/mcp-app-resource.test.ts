import { describe, expect, it } from "vitest";

import { openableLink, readMcpAppDocument } from "./mcp-app-resource";

const answerWith = (content: { _meta?: unknown; blob?: string; text?: string }) => {
    return { contents: [{ mimeType: "text/html;profile=mcp-app", ...content }] };
};

describe(readMcpAppDocument, () => {
    it("gives the document with the two lists the frame honours, as texts, and never the origins to frame", () => {
        const csp = { connectDomains: ["https://api.example.com", 7], frameDomains: ["https://www.example.com"], resourceDomains: ["https://cdn.example.com"] };

        expect(readMcpAppDocument(answerWith({ _meta: { ui: { csp } }, text: "<p>hi</p>" }))).toStrictEqual({
            csp: { connectDomains: ["https://api.example.com"], resourceDomains: ["https://cdn.example.com"] },
            html: "<p>hi</p>",
        });
    });

    it("reads a document sent as bytes, whatever its letters", () => {
        const blob = btoa(String.fromCodePoint(...new TextEncoder().encode("<p>Grüße 👋</p>")));

        expect(readMcpAppDocument(answerWith({ blob }))).toStrictEqual({ csp: {}, html: "<p>Grüße 👋</p>" });
    });

    it("declares nothing for a declaration it cannot read", () => {
        expect(readMcpAppDocument(answerWith({ _meta: { ui: { csp: "*" } }, text: "x" }))?.csp).toStrictEqual({});
    });

    it.each([
        undefined,
        null,
        {},
        { contents: [] },
        { contents: [{ mimeType: "text/html", text: "x" }] },
        answerWith({}),
        { contents: [...answerWith({ text: "a" }).contents, ...answerWith({ text: "b" }).contents] },
    ])("shows nothing for %j", (answer) => {
        expect(readMcpAppDocument(answer)).toBeUndefined();
    });
});

describe(openableLink, () => {
    it("opens web pages", () => {
        expect(openableLink("https://example.com/a?b=c")?.href).toBe("https://example.com/a?b=c");
        // Put together, or the linter "corrects" it to https.
        expect(openableLink(["http", "://example.com"].join(""))?.protocol).toBe("http:");
    });

    it.each([
        // eslint-disable-next-line no-script-url -- the address to refuse
        "javascript:alert(1)",
        "data:text/html,x",
        "file:///etc/passwd",
        "neore://auth/callback",
        "vscode://file/x",
        "https://user:pass@example.com", // secret-scanner:allow a made-up address
        "/chat/new",
        "",
        undefined,
        { href: "https://example.com" },
    ])("refuses %j", (raw) => {
        expect(openableLink(raw)).toBeUndefined();
    });
});
