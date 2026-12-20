import { describe, expect, it } from "vitest";

import { previewTransitions } from "./preview-announce";

const row = (preview?: { reason: string; state: "ended" } | { state: "open" }) => {
    return { name: "vite", pid: 30, port: 5173, startedAt: "Mon Nov 3 10:00:00 2026", ...(preview !== undefined && { preview }) };
};

describe("announcing a preview that ended on its own", () => {
    it("says so once, when a row that had a preview open now has it ended", () => {
        const opened = previewTransitions(new Map(), [row({ state: "open" })]);

        expect(opened.announcements).toEqual([]);

        const ended = previewTransitions(opened.seen, [row({ reason: "the page crashed", state: "ended" })]);

        expect(ended.announcements).toEqual(["The preview of vite on port 5173 closed: the page crashed."]);
        // The same list read again is not a new transition.
        expect(previewTransitions(ended.seen, [row({ reason: "the page crashed", state: "ended" })]).announcements).toEqual([]);
    });

    it("announces a second end after a new preview was opened", () => {
        const first = previewTransitions(previewTransitions(new Map(), [row({ state: "open" })]).seen, [row({ reason: "the page crashed", state: "ended" })]);
        const reopened = previewTransitions(first.seen, [row({ state: "open" })]);
        const again = previewTransitions(reopened.seen, [row({ reason: "the page crashed", state: "ended" })]);

        expect(again.announcements).toHaveLength(1);
    });

    it("stays quiet for an end that was already shown before this list was first read, a close the person made, and a server that left", () => {
        expect(previewTransitions(new Map(), [row({ reason: "the page crashed", state: "ended" })]).announcements).toEqual([]);

        const open = previewTransitions(new Map(), [row({ state: "open" })]).seen;

        expect(previewTransitions(open, [row()]).announcements).toEqual([]);
        expect(previewTransitions(open, []).announcements).toEqual([]);
    });
});
