import type { ReviewThread } from "@neore/backend/source-control/types";
import { describe, expect, it } from "vitest";

import { withChanges } from "./conversation-rules";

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
        const [changed] = withChanges([thread], { replies: { t1: [comment("c1"), comment("c2")] }, resolved: {} });

        expect(changed?.comments.map(({ id }) => id)).toStrictEqual(["c1", "c2"]);
        expect(changed?.commentCount).toBe(6);
    });

    it("lets a conversation resolved here be opened again", () => {
        expect(withChanges([thread], { replies: {}, resolved: { t1: true } })).toMatchObject([{ canUnresolve: true, isResolved: true }]);
    });
});
