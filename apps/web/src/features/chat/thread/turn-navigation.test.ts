import { turnTarget } from "@neore/chat-ui/utils/turn-target";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { measureTurnPosition, onReaderScroll } from "./turn-navigation";

const ORDER = ["a", "b", "c"];

describe("measureTurnPosition", () => {
    const show = (rows: Record<string, { height?: number; top: number }>) => {
        for (const [id, { height = 20, top }] of Object.entries(rows)) {
            const row = document.createElement("div");

            row.dataset.listMessageId = id;
            row.getBoundingClientRect = () => new DOMRect(0, top, 100, height);
            document.body.appendChild(row);
        }
    };

    afterEach(() => document.body.replaceChildren());

    it("steps on from the last target while any of it is on screen, and measures once it is not", () => {
        // `b` is taller than the view, and its start is above it.
        show({ a: { top: -900 }, b: { height: window.innerHeight * 2, top: -100 }, c: { top: window.innerHeight * 3 } });

        expect(turnTarget(ORDER, measureTurnPosition(ORDER, "b"), "previous")).toBe("a");
        expect(measureTurnPosition(ORDER, "a").id).not.toBe("a");
    });

    it("goes to the start of the turn being read when nothing was jumped to", () => {
        show({ a: { top: -900 }, b: { top: -100 }, c: { top: window.innerHeight * 3 } });

        expect(turnTarget(ORDER, measureTurnPosition(ORDER, undefined), "previous")).toBe("b");
    });
});

describe("onReaderScroll", () => {
    it("reports the reader's own scrolling, not the jump's key", async () => {
        const user = userEvent.setup();
        const scrolled = vi.fn();
        const stop = onReaderScroll(scrolled);

        await user.keyboard("{Control>}{ArrowUp}{/Control}");
        expect(scrolled).not.toHaveBeenCalled();

        await user.keyboard("{PageDown}");
        expect(scrolled).toHaveBeenCalledTimes(1);

        stop();
        await user.keyboard("{PageDown}");
        expect(scrolled).toHaveBeenCalledTimes(1);
    });
});
