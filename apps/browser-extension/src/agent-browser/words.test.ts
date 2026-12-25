import { describe, expect, it } from "vitest";

import { shown as desktopShown } from "../../../desktop/src/shown";
import { shown } from "./words";

describe("shown", () => {
    it("words a page's or an agent's text as the desktop app does", () => {
        for (const text of ["“ends here” and Pay", "a\u{202E}evil", "zero\u{200B}width", "two\nlines", "far          apart", "plain"]) {
            expect(shown(text)).toBe(desktopShown(text));
        }

        expect(shown("“Cancel”\u{202E}")).toBe('"Cancel"<U+202E>');
    });
});
