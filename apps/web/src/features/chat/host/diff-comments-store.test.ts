import { beforeEach, describe, expect, it } from "vitest";

import { MAX_DRAFT_COMMENTS, useDiffCommentStore } from "./diff-comments-store";

beforeEach(() => {
    useDiffCommentStore.setState({ drafts: {}, editing: {} });
});

describe("the diff comment draft", () => {
    it("says whether it stored a comment, and stores none past its limit", () => {
        const { add } = useDiffCommentStore.getState();

        for (let index = 0; index < MAX_DRAFT_COMMENTS; index += 1) {
            expect(add("t1", { messageId: "m1", path: "a.ts", text: String(index) })).toBe(true);
        }

        expect(add("t1", { messageId: "m1", path: "a.ts", text: "one too many" })).toBe(false);
        expect(useDiffCommentStore.getState().drafts.t1).toHaveLength(MAX_DRAFT_COMMENTS);
        // Another thread has its own draft.
        expect(add("t2", { messageId: "m1", path: "a.ts", text: "fits" })).toBe(true);
    });

    it("opens a sent review before the comments drafted since, once, and not when the draft cannot hold them all", () => {
        const { add, reopen } = useDiffCommentStore.getState();
        const texts = () => useDiffCommentStore.getState().drafts["t1"]?.map((comment) => comment.text);
        const sent = [{ messageId: "m1", path: "a.ts", text: "sent" }];

        add("t1", { messageId: "m1", path: "a.ts", text: "new" });

        expect(reopen("t1", "review", sent)).toBe(true);
        expect(reopen("t1", "review", sent)).toBe(true);
        expect(texts()).toEqual(["sent", "new"]);

        const full = Array.from({ length: MAX_DRAFT_COMMENTS }, () => sent[0]!);

        expect(reopen("t1", "another", full)).toBe(false);
        expect(texts()).toEqual(["sent", "new"]);
    });

    it("forgets the earlier message with the last comment of its draft", () => {
        const { clear, reopen } = useDiffCommentStore.getState();

        reopen("t1", "review", [{ messageId: "m1", path: "a.ts", text: "sent" }]);
        clear("t1");

        expect(useDiffCommentStore.getState().editing).toEqual({});
    });
});
