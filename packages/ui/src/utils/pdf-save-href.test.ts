// @vitest-environment jsdom

import { describe, expect, it } from "vitest";

import { pdfSaveHref } from "./pdf-save-href";

describe("pdfSaveHref", () => {
    it("links an http(s) or blob URL, trimmed", () => {
        expect(pdfSaveHref(" https://files.example/report.pdf?sig=1 ")).toBe("https://files.example/report.pdf?sig=1");
        expect(pdfSaveHref("blob:https://app.example/1234")).toBe("blob:https://app.example/1234");
    });

    it("links a PDF data URL and no other data URL, raster images included", () => {
        expect(pdfSaveHref("data:application/pdf;base64,JVBERg==")).toBe("data:application/pdf;base64,JVBERg==");
        expect(pdfSaveHref("data:image/png;base64,iVBORw0KGgo=")).toBeUndefined();
        expect(pdfSaveHref("data:text/html,<script>1</script>")).toBeUndefined();
    });

    it("refuses a script or file scheme", () => {
        // eslint-disable-next-line no-script-url -- the scheme under test
        expect(pdfSaveHref("javascript:alert(1)")).toBeUndefined();
        expect(pdfSaveHref("file:///etc/passwd")).toBeUndefined();
    });
});
