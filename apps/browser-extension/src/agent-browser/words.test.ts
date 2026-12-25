import { describe, expect, it } from "vitest";

import { shown as desktopShown } from "../../../desktop/src/shown";
import { shown } from "./words";

describe("shown", () => {
    it("words a page's or an agent's text as the desktop app does", () => {
        for (const text of ["“ends here” and Pay", "a\u202Eevil", "zero\u200Bwidth", "two\nlines", "far          apart", "plain"]) {
            expect(shown(text)).toBe(desktopShown(text));
        }

        expect(shown("“Cancel”\u202E")).toBe('"Cancel"<U+202E>');
    });
});
