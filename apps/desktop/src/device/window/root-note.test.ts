import { describe, expect, it } from "vitest";

import { noteForRoot } from "./root-note";

describe("the note an approved folder carries", () => {
    const notes = [{ note: "The approved folder C:\\Users\\a\\proj is in a place the sandbox cannot reach", path: "C:\\Users\\a\\proj" }];

    it("is the folder's own, by its exact path", () => {
        expect(noteForRoot(notes, "C:\\Users\\a\\proj")).toContain("cannot reach");
        expect(noteForRoot(notes, "C:\\work\\proj")).toBeUndefined();
    });

    it("is nothing where the view has no notes at all (every computer but a Windows one)", () => {
        expect(noteForRoot(undefined, "/home/a/proj")).toBeUndefined();
        expect(noteForRoot([], "/home/a/proj")).toBeUndefined();
    });
});
