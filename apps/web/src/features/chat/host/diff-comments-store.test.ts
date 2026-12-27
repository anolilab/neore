import { MAX_DRAFT_COMMENTS } from "@neore/client-runtime";
import { beforeEach, describe, expect, it } from "vitest";

import { useDiffCommentStore } from "./diff-comments-store";

beforeEach(() => {
    useDiffCommentStore.setState({ drafts: {}, editing: {}, focusDue: {} });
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

    it("opens another review in place of the first, whose comments go, and asks for the focus each time", () => {
        const { add, focused, reopen } = useDiffCommentStore.getState();
        const texts = () => useDiffCommentStore.getState().drafts["t1"]?.map((comment) => comment.text);
        const review = (text: string) => [{ messageId: "m1", path: "a.ts", text }];

        reopen("t1", "review-a", review("a"));
        focused("t1");
        add("t1", { messageId: "m1", path: "a.ts", text: "new" });
        reopen("t1", "review-b", review("b"));

        expect(texts()).toEqual(["b", "new"]);
        expect(useDiffCommentStore.getState()).toMatchObject({ editing: { t1: { messageId: "review-b" } }, focusDue: { t1: true } });

        reopen("t1", "review-a", review("a"));
        expect(texts()).toEqual(["a", "new"]);

        focused("t1");
        reopen("t1", "review-a", review("a"));
        expect(useDiffCommentStore.getState().focusDue).toEqual({ t1: true });
    });

    it("forgets the earlier message with the last comment of its draft", () => {
        const { clear, reopen } = useDiffCommentStore.getState();

        reopen("t1", "review", [{ messageId: "m1", path: "a.ts", text: "sent" }]);
        clear("t1");

        expect(useDiffCommentStore.getState().editing).toEqual({});
    });

    it("takes no message's place any more once it was sent, with a comment added while it went", () => {
        const { add, clear, reopen } = useDiffCommentStore.getState();

        reopen("t1", "review", [{ messageId: "m1", path: "a.ts", text: "sent" }]);
        const ids = useDiffCommentStore.getState().drafts["t1"]?.map((comment) => comment.id) ?? [];

        add("t1", { messageId: "m1", path: "a.ts", text: "late" });
        clear("t1", ids);

        expect(useDiffCommentStore.getState().editing).toEqual({});
        expect(useDiffCommentStore.getState().drafts["t1"]).toHaveLength(1);
    });
});
