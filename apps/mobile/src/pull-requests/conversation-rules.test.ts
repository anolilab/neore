import type { ReviewThread } from "@neore/backend/source-control/types";
import { describe, expect, it } from "vitest";

import { notYetRead, withChanges } from "./conversation-rules";

const comment = (id: string) => {
    return { authorLogin: "bo", body: id, createdAt: 0, id };
};

const thread: ReviewThread = {
    canResolve: true,
    canUnresolve: false,
    commentCount: 5,
    comments: [comment("c1")],
    id: "t1",
    isOutdated: false,
    isResolved: false,
    line: 1,
    path: "a.ts",
    side: "new",
    startLine: null,
};

describe("the conversations with what was done to them here", () => {
    it("adds a reply once, though the read it is shown over has it already, and still knows the thread was cut", () => {
        const replies = [
            { at: 1, reply: comment("c1"), threadId: "t1" },
            { at: 1, reply: comment("c2"), threadId: "t1" },
        ];
        const [changed] = withChanges([thread], replies);

        expect(changed?.comments.map(({ id }) => id)).toStrictEqual(["c1", "c2"]);
        expect(changed?.commentCount).toBe(6);
    });

    it("lets a conversation resolved here be opened again", () => {
        expect(withChanges([thread], [{ at: 1, isResolved: true, threadId: "t1" }])).toMatchObject([{ canUnresolve: true, isResolved: true }]);
    });

    it("drops a change only for a read that started after the host had taken it", () => {
        const change = { at: 100 };

        expect(notYetRead([change], undefined)).toStrictEqual([change]);
        expect(notYetRead([change], 99)).toStrictEqual([change]);
        expect(notYetRead([change], 101)).toStrictEqual([]);
    });
});
