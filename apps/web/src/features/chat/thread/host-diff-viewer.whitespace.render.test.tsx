/** An agent's diff without the changes that are only whitespace, and that a comment on it says the same as on the whole diff. */
import { composeDiffComments, draftFromSent, parseDiffComments } from "@neore/client-runtime";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import { useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";

import { useDialogSearch } from "./agent-diff-search";
import HostDiffViewer from "./host-diff-viewer";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => <>{(value === 1 ? one : other).split("#").join(String(value))}</>,
        Trans: ({ children }: { children: unknown }) => <>{children as never}</>,
        useLingui: () => {
            return { t: text };
        },
    };
});

/** The diff of a dialog of its own. */
const Alone = (props: ComponentProps<typeof HostDiffViewer>) => <HostDiffViewer {...props} search={useDialogSearch(vi.fn()).search} />;

const PATCH = [
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,5 +1,6 @@",
    " first",
    "-one",
    "-two",
    "-old",
    "+  one",
    "+  two",
    "+  new",
    "+added",
    " last",
    "@@ -20,2 +21,2 @@",
    " near",
    "-far",
    "+  far",
].join("\n");

const ADD = /^Add/u;
const FOLDED = /^Only whitespace has changed in lines 21 to 22/u;
const NOTHING_ELSE = /Only whitespace has changed in this file\./u;
const HIDDEN = /whitespace changes? (?:is|are) hidden/u;
const SHOW_ALL = { name: "Show whitespace changes" };
const viewer = (comment = true) => <Alone comment={comment ? { messageId: "m1", threadId: "t1" } : undefined} patch={PATCH} />;
const options = () => screen.getAllByRole("option").map((option) => option.getAttribute("aria-label")?.replace(" Press Enter to show them.", ""));
/** By the very label: a query by name takes several blanks for one. */
const line = (label: string): HTMLElement => {
    const found = screen.getAllByRole("option").find((option) => option.getAttribute("aria-label") === label);

    if (found === undefined) {
        throw new Error(`No line "${label}"`);
    }

    return found;
};

const focused = () => document.activeElement?.getAttribute("aria-label");

describe("HostDiffViewer: whitespace changes hidden", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
        useDiffViewStore.setState({ hideWhitespace: true, sideBySide: false });
        useDiffCommentStore.setState({ drafts: {} });
        useUnfinishedCommentsStore.setState({ boxes: {} });
    });

    it("draws a re-spaced line as the new one, unchanged, and a hunk with nothing else in one line", () => {
        render(viewer());

        expect(options()).toEqual([
            "Line 1, unchanged:  first",
            "Line 2, unchanged:    one",
            "Line 3, unchanged:    two",
            "Line 4, removed: -old",
            "Line 4, added: +  new",
            "Line 5, added: +added",
            "Line 6, unchanged:  last",
            "Only whitespace has changed in lines 21 to 22.",
        ]);
        expect(screen.getByText("3 whitespace changes are hidden.")).toBeTruthy();
    });

    it("is a choice beside the other one, and is off until it is made", async () => {
        const user = userEvent.setup();

        useDiffViewStore.setState({ hideWhitespace: false });
        render(viewer());
        expect(screen.queryByText(HIDDEN)).toBeNull();

        const toggle = screen.getByRole("button", { name: "Hide whitespace changes" });

        expect(toggle.getAttribute("aria-pressed")).toBe("false");
        await user.click(toggle);
        expect(toggle.getAttribute("aria-pressed")).toBe("true");
        expect(screen.getByText(HIDDEN)).toBeTruthy();
    });

    it("shows a selected line as the patch has it, and hides it again once it is let go", async () => {
        const user = userEvent.setup();

        render(viewer());
        await user.click(line("Line 2, unchanged:    one"));

        expect(options().slice(1, 3)).toEqual(["Line 2, removed: -one", "Line 2, added: +  one"]);
        expect(screen.getByRole("option", { selected: true }).getAttribute("aria-label")).toBe("Line 2, added: +  one");
        expect(focused()).toBe("Line 2, added: +  one");

        await user.keyboard("{Escape}");
        expect(options()[1]).toBe("Line 2, unchanged:    one");
    });

    it.each([
        ["one re-spaced line", "Line 2, unchanged:    one", "Line 2, added: +  one", "Line 2, unchanged:    one", "Line 2, added: +  one"],
        [
            "several lines, hidden ones among them",
            "Line 1, unchanged:  first",
            "Line 1, unchanged:  first",
            "Line 6, unchanged:  last",
            "Line 6, unchanged:  last",
        ],
    ])("says the same to the agent, letter by letter, about %s", async (_name, quietFrom, from, quietTo, to) => {
        const messageFor = async (first: string, last: string): Promise<string> => {
            const user = userEvent.setup();
            const { unmount } = render(viewer());

            await user.click(line(first));

            if (first !== last) {
                await user.keyboard("{Shift>}");
                await user.click(line(last));
                await user.keyboard("{/Shift}");
            }

            await user.keyboard("{Enter}");
            await user.keyboard("Why?");
            await user.click(screen.getByRole("button", { name: ADD }));
            unmount();

            const message = composeDiffComments(useDiffCommentStore.getState().drafts["t1"] ?? []);

            useDiffCommentStore.setState({ drafts: {} });

            return message.ok ? message.text : "";
        };
        const quiet = await messageFor(quietFrom, quietTo);

        useDiffViewStore.setState({ hideWhitespace: false });

        const whole = await messageFor(from, to);

        expect(quiet).not.toBe("");
        expect(quiet).toBe(whole);

        const [comment] = draftFromSent(parseDiffComments(quiet)?.comments ?? [], [{ id: "m1", patch: PATCH, paths: ["src/a.ts"] }]);

        expect(comment?.range?.quoted.length).toBeGreaterThan(0);
    });

    it("keeps a line with a comment on it as the patch has it", async () => {
        const user = userEvent.setup();

        render(viewer());
        await user.click(line("Line 3, unchanged:    two"));
        await user.keyboard("{Enter}Why?");
        await user.click(screen.getByRole("button", { name: ADD }));

        expect(options().slice(1, 5)).toEqual(["Line 2, unchanged:    one", "Line 3, removed: -two", "Line 4, removed: -old", "Line 3, added: +  two"]);
        expect(screen.getByText("2 whitespace changes are hidden.")).toBeTruthy();
    });

    it("goes through the lines with the arrows, and shows a folded hunk with Enter", async () => {
        const user = userEvent.setup();

        render(viewer());
        act(() => line("Line 6, unchanged:  last").focus());
        await user.keyboard("{ArrowDown}");
        expect(focused()).toMatch(FOLDED);

        // Nothing of it can be commented on while it is not shown.
        await user.keyboard("c");
        expect(screen.queryByRole("textbox")).toBeNull();

        await user.keyboard("{Enter}");
        expect(focused()).toBe("Line 21, unchanged:  near");
        expect(options().slice(-2)).toEqual(["Line 21, removed: -far", "Line 22, added: +  far"]);
    });

    it("does not stop at a folded hunk with the review keys", async () => {
        const user = userEvent.setup();

        render(viewer());
        act(() => line("Line 1, unchanged:  first").focus());
        await user.keyboard("j");
        expect(focused()).toBe("Line 1, unchanged:  first");

        await user.click(screen.getByRole("button", SHOW_ALL));
        act(() => line("Line 1, unchanged:  first").focus());
        await user.keyboard("j");
        expect(focused()).toBe("Line 21, unchanged:  near");
    });

    it("shows all of a file, and hides it again, with the focus on the same button", async () => {
        const user = userEvent.setup();

        render(viewer(false));
        await user.click(screen.getByRole("button", SHOW_ALL));
        expect(screen.getByText("-far")).toBeTruthy();
        expect(screen.queryByText(HIDDEN)).toBeNull();

        // The toggle over the diff has the same name: the file's own comes after it.
        const again = screen.getAllByRole("button", { name: "Hide whitespace changes" })[1] as HTMLElement;

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(again);
        await user.click(again);
        expect(screen.getByText(HIDDEN)).toBeTruthy();
    });

    it("shows a folded hunk of a diff that is only read, and goes on at it", async () => {
        const user = userEvent.setup();

        render(viewer(false));
        await user.click(screen.getByRole("button", { name: "Show" }));

        expect(focused()).toBe("Change: @@ -20,2 +21,2 @@");
        expect(screen.getByText("2 whitespace changes are hidden.")).toBeTruthy();
    });

    it("says that nothing else has changed in a file", () => {
        render(<Alone comment={{ messageId: "m1", threadId: "t1" }} patch={"--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-a\n+ a"} />);

        expect(screen.getByText(NOTHING_ELSE)).toBeTruthy();
        expect(screen.queryByRole("listbox")).toBeNull();
    });
});
