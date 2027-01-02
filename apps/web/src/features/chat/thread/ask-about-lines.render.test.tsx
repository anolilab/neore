/** Asking about lines of an agent's diff: what reaches the message box, when, and who can ask. */

import { render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import { useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";

import { resetComposerPrefillForTests, useComposerPrefill } from "./composer-prefill";
import HostChanges from "./host-changes";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).split("#").join(String(value)),
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: text };
        },
    };
});
// Asks the computer about one block of the diff, over the chat and the backend: neither is here (`block-undo.stories.tsx`).
vi.mock("@/features/chat/checkpoints/block-undo", () => {
    return { BlockUndoProvider: ({ children }: { children: unknown }) => children };
});

// The draft reaches for the backend; it has its own suite (`host/diff-comments.render.test.tsx`).
vi.mock("@/features/chat/host/diff-comments-draft", () => {
    return { default: () => null };
});

// The dialog's scroll area measures itself; jsdom has no layout.
/* eslint-disable class-methods-use-this -- an inert stand-in */
class InertResizeObserver {
    public disconnect(): void {}

    public observe(): void {}

    public unobserve(): void {}
}
/* eslint-enable class-methods-use-this */

const patchOf = (count: number, line: (index: number) => string): string => {
    const added = Array.from({ length: count }, (_, index) => `+${line(index + 1)}`);

    return ["--- /dev/null", "+++ b/src/a.ts", `@@ -0,0 +1,${String(count)} @@`, ...added, ""].join("\n");
};
const SMALL = patchOf(5, (index) => `line ${String(index)}`);
// eslint-disable-next-line testing-library/no-node-access -- focus placement is what these tests assert
const focused = () => document.activeElement;

const ASK = /^Ask about lines/u;
const TOO_LARGE = "Quote up to 60 lines or 8 KiB at a time. Select less and try again.";
const FIRST = /^Line 1, /u;
const taken = vi.fn<(text: string, label?: string) => void>();

/** Stands for the message box of the chat `t1`. */
const mountComposer = () => renderHook(() => useComposerPrefill("t1", taken));
const openDiff = async (patch = SMALL, commentable = true) => {
    const user = userEvent.setup();

    render(<HostChanges changes={{ files: [{ added: 1, path: "src/a.ts", removed: 0 }], patch }} {...(commentable && { messageId: "m1", threadId: "t1" })} />);
    await user.click(screen.getByRole("button", { name: "Open diff" }));
    await screen.findByRole("dialog");

    return user;
};
const selectTo = async (user: ReturnType<typeof userEvent.setup>, last: number) => {
    const end = new RegExp(`^Line ${String(last)}, `, "u");

    await user.click(screen.getByRole("option", { name: FIRST }));
    await user.keyboard("{Shift>}");
    await user.click(screen.getByRole("option", { name: end }));
    await user.keyboard("{/Shift}");
};

describe("asking about lines of an agent's diff", () => {
    beforeEach(() => {
        vi.stubGlobal("ResizeObserver", InertResizeObserver);
        Element.prototype.scrollIntoView = vi.fn();
        taken.mockClear();
        resetComposerPrefillForTests();
        useDiffViewStore.setState({ hideWhitespace: false, sideBySide: false });
        useDiffCommentStore.setState({ drafts: {} });
        useUnfinishedCommentsStore.setState({ boxes: {} });
    });

    it("closes the dialog, and then gives the message box the lines as a named prompt", async () => {
        mountComposer();

        const user = await openDiff();

        await selectTo(user, 2);
        expect(taken).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Ask about lines 1-2" }));
        await waitFor(() => expect(taken).toHaveBeenCalledOnce());
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(taken).toHaveBeenCalledWith(
            "From the diff of your changes, src/a.ts, lines 1-2:\n```diff\n@@ -0,0 +1,5 @@\n+line 1\n+line 2\n```",
            "src/a.ts:1-2",
        );
        // What was opened the dialog with does not take the focus from the box.
        expect(focused()).toBe(document.body);
        // No comment came of it.
        expect(useDiffCommentStore.getState().drafts).toEqual({});
        expect(useUnfinishedCommentsStore.getState().boxes).toEqual({});
    });

    it.each([
        ["more than 60 lines", patchOf(61, String), 61, 60],
        ["more than 8 KiB", patchOf(3, () => "é".repeat(2000)), 3, 2],
    ])("refuses %s whole and says why before it is pressed", async (_name, patch, last, allowed) => {
        mountComposer();

        const user = await openDiff(patch);

        await selectTo(user, last);

        const button = screen.getByRole("button", { name: ASK });

        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText(TOO_LARGE).id).toBe(button.getAttribute("aria-describedby"));
        await user.click(button);
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(taken).not.toHaveBeenCalled();

        await selectTo(user, allowed);
        expect(screen.queryByText(TOO_LARGE)).toBeNull();
        expect(screen.getByRole("button", { name: ASK }).getAttribute("aria-disabled")).toBe("false");
    });

    it("is not offered where no message box takes the lines", async () => {
        const user = await openDiff();

        await selectTo(user, 2);
        expect(screen.getByRole("button", { name: "Comment on lines 1-2" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: ASK })).toBeNull();
    });

    it("gives the focus back to what opened the dialog when nothing was asked", async () => {
        mountComposer();

        const user = await openDiff();

        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        await waitFor(() => expect(focused()).toBe(screen.getByRole("button", { name: "Open diff" })));
        expect(taken).not.toHaveBeenCalled();
    });
});
