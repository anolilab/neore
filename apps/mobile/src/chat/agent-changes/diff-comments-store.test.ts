import { composeDiffComments, MAX_DRAFT_COMMENTS, parseDiffComments, parsePatchFiles } from "@neore/client-runtime";
import { describe, expect, it } from "vitest";

import { createReturnedPrompts } from "../returned-prompts";
import type { CommentPlace, DiffComments } from "./diff-comments-store";
import { createDiffComments } from "./diff-comments-store";
import { pickLine, selectedRange } from "./selection";

const FILE: CommentPlace = { messageId: "m1", path: "b.md" };

const start = (returned = createReturnedPrompts()): DiffComments => {
    let count = 0;

    return createDiffComments({
        randomId: () => {
            count += 1;

            return `c${String(count)}`;
        },
        refusals: returned,
    });
};

const isSaved = (store: DiffComments, chat: string, text: string, place = FILE): boolean => {
    store.start(chat, place);
    store.type(chat, text);

    return store.save(chat);
};
const textsOf = (store: DiffComments, chat = "t1"): string[] => store.get(chat).comments.map((comment) => comment.text);

describe(createDiffComments, () => {
    it("keeps what is typed when its box is closed, and drops it only when it is canceled", () => {
        const store = start();

        store.start("t1", FILE);
        store.type("t1", "half a tho");
        store.close("t1");

        expect(store.get("t1").box).toMatchObject({ isOpen: false, text: "half a tho" });

        store.reopen("t1");
        store.cancel("t1");

        expect(store.get("t1")).toStrictEqual({ comments: [] });
    });

    it("opens the unfinished comment instead of another one, and says so", () => {
        const store = start();

        store.start("t1", FILE);
        store.type("t1", "unfinished");
        store.close("t1");
        store.start("t1", { messageId: "m1", path: "other.ts" });

        expect(store.get("t1").box).toMatchObject({ isOpen: true, isRefused: true, place: FILE, text: "unfinished" });
        // Another chat has its own.
        expect(isSaved(store, "t2", "fine")).toBe(true);
    });

    it("keeps no box that nothing was typed into", () => {
        const store = start();

        store.start("t1", FILE);
        store.close("t1");

        expect(store.get("t1").box).toBeUndefined();
    });

    it("holds 30 comments: the 31st stays in its box, and a drafted one can still be changed", () => {
        const store = start();

        for (let index = 0; index < MAX_DRAFT_COMMENTS; index += 1) {
            expect(isSaved(store, "t1", String(index))).toBe(true);
        }

        expect(isSaved(store, "t1", "one too many")).toBe(false);
        expect(store.get("t1").box?.text).toBe("one too many");

        store.cancel("t1");

        const [first] = store.get("t1").comments;

        store.start("t1", FILE, first);
        store.type("t1", "changed");

        expect(store.save("t1")).toBe(true);
        expect(textsOf(store).slice(0, 2)).toStrictEqual(["changed", "1"]);
    });

    it("empties the draft of what was sent when the server has it, not before, and of nothing newer", () => {
        const store = start();

        isSaved(store, "t1", "sent");
        isSaved(store, "t1", "sent, then changed");
        store.sending("t1", "the message");
        store.accepted("t1", "another message");
        store.accepted("t2", "the message");

        expect(textsOf(store)).toHaveLength(2);

        isSaved(store, "t1", "added since");
        store.start("t1", FILE, store.get("t1").comments[1]);
        store.type("t1", "new words");
        store.save("t1");
        store.accepted("t1", "the message");

        expect(textsOf(store)).toStrictEqual(["new words", "added since"]);
    });

    it("answers the earlier message a changed draft takes the place of, and not itself when it is sent again", () => {
        const store = start();

        isSaved(store, "t1", "first");

        expect(store.sending("t1", "one comment")).toBeUndefined();
        expect(store.sending("t1", "one comment")).toBeUndefined();

        isSaved(store, "t1", "second");

        expect(store.sending("t1", "two comments")).toBe("one comment");
        expect(store.sending("t2", "another chat's")).toBeUndefined();
    });

    it("forgets a refused chat and keeps the others, and forgets all at sign-out", () => {
        const returned = createReturnedPrompts();
        const store = start(returned);

        isSaved(store, "t1", "of a locked chat");
        store.start("t1", FILE);
        store.type("t1", "unfinished");
        isSaved(store, "t2", "another's");
        returned.forget("t1");

        expect(store.get("t1")).toStrictEqual({ comments: [] });
        expect(textsOf(store, "t2")).toStrictEqual(["another's"]);

        store.clear();

        expect(textsOf(store, "t2")).toStrictEqual([]);
    });

    it("writes the message the web writes for the same comments, letter by letter, and reads it back", () => {
        const patch = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -3,3 +3,4 @@", " keep one", "-old line", "+new line", "+another new line", " keep two", ""].join("\n");
        const lines = parsePatchFiles(patch)[0]?.lines ?? [];
        const store = start();
        const place = (from: number, to: number): CommentPlace => {
            const first = pickLine(lines, undefined, from);
            const chosen = pickLine(lines, first, to);

            return { messageId: "m1", path: "src/a.ts", range: chosen && selectedRange(lines, chosen) };
        };

        isSaved(store, "t1", "Use one name.\nNot two. ", place(4, 3));
        isSaved(store, "t1", "Why?", place(2, 2));
        isSaved(store, "t1", "Split this file");

        const message = composeDiffComments(store.get("t1").comments);
        // `apps/web/.../diff-comments.render.test.tsx` pins the web's message for these comments to the same text.
        const expected = [
            "I reviewed the changes you made and have 3 comments on the diff. Please address each one.",
            "",
            "Comment 1 on src/a.ts, lines 4-5:",
            "```diff",
            "@@ -3,3 +3,4 @@",
            "+new line",
            "+another new line",
            "```",
            "Use one name.",
            "Not two.",
            "",
            "Comment 2 on src/a.ts, lines 4 (removed):",
            "```diff",
            "@@ -3,3 +3,4 @@",
            "-old line",
            "```",
            "Why?",
            "",
            "Comment 3 on b.md (the whole file):",
            "Split this file",
        ].join("\n");

        expect(message).toStrictEqual({ ok: true, text: expected, truncated: false });
        expect(parseDiffComments(expected)?.comments.map((comment) => comment.text)).toStrictEqual(["Use one name.\nNot two.", "Why?", "Split this file"]);
    });
});
