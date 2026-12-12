import { describe, expect, it } from "vitest";

import { opensWithNavigation } from "./open-route";

describe(opensWithNavigation, () => {
    it("moves the address to a background tab that was brought forward, though the page already shows another chat", () => {
        expect(opensWithNavigation("focused", "routed", "background")).toBe(true);
    });

    it("leaves the address when the chat it names is the one brought forward", () => {
        expect(opensWithNavigation("focused", "same", "same")).toBe(false);
    });

    it("leaves the address on the page's chat when the opened chat got a pane of its own", () => {
        expect(opensWithNavigation("opened", "routed", "new")).toBe(false);
    });

    it("opens the chat as the page's own when no chat is shown or the layout could not be read", () => {
        expect(opensWithNavigation("opened", undefined, "new")).toBe(true);
        expect(opensWithNavigation(undefined, "routed", "new")).toBe(true);
    });
});
