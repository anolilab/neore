import { describe, expect, it, vi } from "vitest";

import type { PageNotesState } from "./use-page-notes";
import { refusePageNotes } from "./use-page-notes";

const state = (over: Partial<PageNotesState> = {}): PageNotesState => {
    return {
        accountId: undefined,
        attachedCount: () => 0,
        hasFanOutPick: false,
        hasRoom: () => true,
        isDisabled: false,
        isEditing: false,
        isStateless: false,
        isTextMode: true,
        maxFiles: 20,
        mustSignIn: false,
        ownAccountId: "me",
        prepare: () => {},
        ...over,
    };
};

describe("which composer takes notes on places of a page", () => {
    it("takes them when nothing stands in the way", () => {
        expect(refusePageNotes(state(), 3)).toBeUndefined();
    });

    it("refuses in the order of the policy: the box, then editing, the chat's kind, signing in, the count", () => {
        const everything = state({ isDisabled: true, isEditing: true, isStateless: true, isTextMode: false, maxFiles: 1, mustSignIn: true });

        expect(refusePageNotes(everything, 3)).toBe("no-box");
        expect(refusePageNotes({ ...everything, isDisabled: false }, 3)).toBe("editing");
        expect(refusePageNotes({ ...everything, isDisabled: false, isEditing: false }, 3)).toBe("wrong-mode");
        expect(refusePageNotes({ ...everything, isDisabled: false, isEditing: false, isTextMode: true }, 3)).toBe("text-only");
        expect(refusePageNotes({ ...everything, isDisabled: false, isEditing: false, isStateless: false, isTextMode: true }, 3)).toBe("signed-out");
        expect(refusePageNotes({ ...everything, isDisabled: false, isEditing: false, isStateless: false, isTextMode: true, mustSignIn: false }, 3)).toBe(
            "too-many-files",
        );
    });

    it("refuses notes that with the lines in the message are more than one page holds, after the count of files", () => {
        expect(refusePageNotes(state({ hasRoom: () => false }), 1)).toBe("too-long");
        expect(refusePageNotes(state({ hasRoom: () => false, maxFiles: 1 }), 3)).toBe("too-many-files");
    });

    it("is not for another account's notes, nor while a comparison waits for a pick", () => {
        expect(refusePageNotes(state({ accountId: "someone" }), 1)).toBe("no-box");
        expect(refusePageNotes(state({ accountId: "me" }), 1)).toBeUndefined();
        expect(refusePageNotes(state({ hasFanOutPick: true }), 1)).toBe("no-box");
    });

    it("gets the stored draft back before it counts, and only for a composer that is going to take them", () => {
        const order: string[] = [];
        const counted = state({
            attachedCount: () => {
                order.push("count");

                return 19;
            },
            prepare: () => {
                order.push("restore");
            },
        });

        expect(refusePageNotes(counted, 2)).toBe("too-many-files");
        expect(order).toEqual(["restore", "count"]);

        const restore = vi.fn();

        refusePageNotes(state({ isEditing: true, prepare: restore }), 1);

        expect(restore).not.toHaveBeenCalled();
    });
});
