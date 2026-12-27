import { parsePatchFiles } from "@neore/client-runtime";
import { describe, expect, it } from "vitest";

import { isSelected, pickLine, selectedRange, stepSelection } from "./selection";

const PATCH = ["--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,3 @@", " one", "-two", String.raw`\ No newline at end of file`, "+two!", "+three", "@@ -20,1 +21,1 @@", "-gone", "+here", ""].join("\n");
const lines = parsePatchFiles(PATCH)[0]?.lines ?? [];
// By position: 0 hunk, 1 one, 2 -two, 3 note, 4 +two!, 5 +three, 6 hunk, 7 -gone, 8 +here.

describe("choosing lines", () => {
    it("chooses a line, then up to another one, in either direction, always from the first", () => {
        const first = pickLine(lines, undefined, 4);

        expect(first).toStrictEqual({ anchor: 4, head: 4 });
        expect(pickLine(lines, first, 5)).toStrictEqual({ anchor: 4, head: 5 });
        expect(pickLine(lines, { anchor: 4, head: 5 }, 1)).toStrictEqual({ anchor: 4, head: 1 });
        expect(pickLine(lines, { anchor: 4, head: 1 }, 4)).toStrictEqual(first);
    });

    it("starts anew in another hunk, and leaves the choice alone for a line that is none of the file's", () => {
        expect(pickLine(lines, { anchor: 1, head: 4 }, 7)).toStrictEqual({ anchor: 7, head: 7 });
        expect(pickLine(lines, { anchor: 1, head: 4 }, 6)).toStrictEqual({ anchor: 1, head: 4 });
        expect(pickLine(lines, undefined, 3)).toBeUndefined();
    });

    it("steps line by line over the no-newline note, and not out of the hunk", () => {
        expect(stepSelection(lines, { anchor: 2, head: 2 }, 1)).toStrictEqual({ anchor: 2, head: 4 });
        expect(stepSelection(lines, { anchor: 5, head: 4 }, -1)).toStrictEqual({ anchor: 5, head: 2 });
        expect(stepSelection(lines, { anchor: 5, head: 5 }, 1)).toBeUndefined();
        expect(stepSelection(lines, { anchor: 1, head: 1 }, -1)).toBeUndefined();
        expect(stepSelection(lines, { anchor: 8, head: 8 }, 1)).toBeUndefined();
    });

    it("quotes what is chosen, without the note", () => {
        expect([1, 2, 5].map((index) => isSelected({ anchor: 4, head: 2 }, index))).toStrictEqual([false, true, false]);
        expect(selectedRange(lines, { anchor: 4, head: 2 })).toMatchObject({ from: 2, quoted: ["-two", "+two!"], side: "new", to: 2 });
        expect(selectedRange(lines, { anchor: 7, head: 7 })).toMatchObject({ from: 20, side: "old", to: 20 });
    });
});
