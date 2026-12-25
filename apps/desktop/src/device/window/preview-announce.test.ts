import { describe, expect, it } from "vitest";

import type { PreviewMark } from "../../acp/preview/controller";
import { previewTransitions } from "./preview-announce";

const row = (preview?: PreviewMark) => {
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

    it("says once that a share ended by itself, and still says when its preview ends", () => {
        const shared = row({ share: { connected: true, state: "shared", until: 1 }, state: "open" });
        const over = row({ share: { reason: "the connection was lost", state: "unshared" }, state: "open" });
        const seen = previewTransitions(new Map(), [shared]);
        const ended = previewTransitions(seen.seen, [over]);

        expect(seen.announcements).toEqual([]);
        expect(ended.announcements).toEqual(["The preview of vite on port 5173 is no longer shared: the connection was lost."]);
        expect(previewTransitions(ended.seen, [over]).announcements).toEqual([]);
        expect(previewTransitions(ended.seen, [row({ reason: "the page crashed", state: "ended" })]).announcements).toHaveLength(1);
        expect(previewTransitions(seen.seen, [row({ reason: "the page crashed", state: "ended" })]).announcements).toHaveLength(1);
        // Stopped by the person: the mark is gone, and nothing is explained.
        expect(previewTransitions(seen.seen, [row({ state: "open" })]).announcements).toEqual([]);
    });
});
