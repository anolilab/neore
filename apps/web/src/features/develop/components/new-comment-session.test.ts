import { describe, expect, it, vi } from "vitest";

import { createNewCommentStore } from "./new-comment-session";

const PATH = "src/a.ts";

describe("createNewCommentStore", () => {
    it("lends focus only to the form of a comment that was just opened, not to a later one because the same line was clicked again", () => {
        const store = createNewCommentStore();

        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");

        // The form that mounts for the new comment takes the focus that was asked for.
        expect(store.takeFocus(PATH)).toBe("textarea");

        // Clicking the line whose box is open again changes nothing and arms nothing for a form that mounts later.
        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");

        expect(store.takeFocus(PATH)).toBeUndefined();
    });

    it("keeps the place of a comment the same object while its text changes, and gives a new one when it moves", () => {
        const store = createNewCommentStore();

        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");

        const place = store.getPlace(PATH);

        store.change(PATH, "typing");

        expect(store.getPlace(PATH)).toBe(place);

        store.open(PATH, "a".repeat(40), "main", "old", 3, "+kept");

        expect(store.getPlace(PATH)).not.toBe(place);
        expect(store.getPlace(PATH)).toMatchObject({ line: 3, side: "old" });
    });

    it("tells its subscribers on every change", () => {
        const store = createNewCommentStore();
        const listener = vi.fn();

        store.subscribe(listener);
        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");
        store.change(PATH, "x");

        expect(listener).toHaveBeenCalledTimes(2);
    });

    it("does not replace a comment kept apart from the diff, with text in it, when another line is clicked", () => {
        const store = createNewCommentStore();

        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");
        store.change(PATH, "unsaved thought");
        store.detach(PATH);
        store.open(PATH, "a".repeat(40), "main", "new", 9, "+other");

        expect(store.get(PATH)).toMatchObject({ line: 3, sha: "a".repeat(40), text: "unsaved thought" });
    });

    it("moves an open comment with typed text to the line that was clicked, and keeps the text", () => {
        const store = createNewCommentStore();

        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");
        store.change(PATH, "unsaved thought");
        expect(store.open(PATH, "a".repeat(40), "main", "old", 9, "-other")).toBe(true);

        expect(store.get(PATH)).toMatchObject({ line: 9, lineText: "-other", side: "old", text: "unsaved thought" });
    });

    it("opens a new editor on the same coordinate when the open one is kept apart or on another comparison", () => {
        const store = createNewCommentStore();

        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");

        const first = store.get(PATH);

        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");

        expect(store.get(PATH)).toBe(first);

        store.detach(PATH);
        store.open(PATH, "b".repeat(40), "main", "new", 3, "+kept");

        expect(store.get(PATH)).not.toBe(first);
        expect(store.get(PATH)).toMatchObject({ detached: false, sha: "b".repeat(40) });
    });

    it("does replace a kept-apart comment that has no text", () => {
        const store = createNewCommentStore();

        store.open(PATH, "a".repeat(40), "main", "new", 3, "+kept");
        store.detach(PATH);
        store.open(PATH, "b".repeat(40), "main", "new", 9, "+other");

        expect(store.get(PATH)).toMatchObject({ line: 9 });
    });

    it("remembers the base of a comment by the id the host gave it, and never of a save that was refused", () => {
        const store = createNewCommentStore();

        store.recordSaved("c1", "main");
        store.recordSaved(undefined, "release");
        store.recordSaved("c2", "release");

        expect(store.getSavedBases().get("c1")).toEqual({ base: "main", baseSha: undefined });
        expect(store.getSavedBases().get("c2")).toEqual({ base: "release", baseSha: undefined });
        expect(store.getSavedBases().size).toBe(2);
    });
});
