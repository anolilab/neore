import { describe, expect, it } from "vitest";

import { dotColor, headerLine } from "./header-line";
import { collectionText } from "./text";

const text = collectionText("en");

describe(headerLine, () => {
    it.each([
        [{ archivedCount: 0, shownCount: 3, status: "needsYou", waiting: 2 }, "3 · needs you (2)"],
        [{ archivedCount: 0, shownCount: 3, status: "failed", waiting: 0 }, "3 · failed"],
        [{ archivedCount: 0, shownCount: 3, status: "working", waiting: 0 }, "3 · working"],
        [{ archivedCount: 0, shownCount: 3, status: "unread", waiting: 0 }, "3 · new reply"],
        [{ archivedCount: 0, shownCount: 3, status: "idle", waiting: 0 }, "3"],
        [{ archivedCount: 0, shownCount: 3 }, "3"],
        [{ archivedCount: 2, shownCount: 0, status: "none", waiting: 0 }, "0 · all archived"],
        [{ archivedCount: 0, shownCount: 0, status: "none", waiting: 0 }, "0"],
    ] as const)("reads %j as %s", (summary, expected) => {
        expect(headerLine(summary, text)).toBe(expected);
    });
});

describe(dotColor, () => {
    it("falls back to gray for a colour this build does not know", () => {
        expect(dotColor("chartreuse")).toBe(dotColor("gray"));
        expect(dotColor("red")).not.toBe(dotColor("gray"));
    });
});
