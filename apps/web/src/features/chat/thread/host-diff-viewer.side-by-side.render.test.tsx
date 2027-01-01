/** An agent's diff side by side: where a selection goes, and that a comment says the same as one made in one column. */
import { composeDiffComments, draftFromSent, parseDiffComments } from "@neore/client-runtime";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import { useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";

import { useDialogSearch } from "./agent-diff-search";
import HostDiffViewer from "./host-diff-viewer";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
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
    "@@ -1,6 +1,6 @@",
    " first",
    "-old one",
    "-old two",
    "+new one",
    "+new two",
    " middle",
    "-old three",
    "+new three",
    " last",
].join("\n");

const ADD = /^Add/u;
const line = (text: string) => screen.getByRole("option", { name: new RegExp(`: .?${text}$`, "u") });
const selected = () => screen.queryAllByRole("option", { selected: true }).map((option) => option.dataset.line);
// eslint-disable-next-line testing-library/no-node-access -- focus placement is what these tests assert
const focused = () => document.activeElement;
const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get");
const observers = new Set<() => void>();
const viewer = () => <Alone comment={{ messageId: "m1", threadId: "t1" }} patch={PATCH} />;

/** Comments on the lines from one to another, and gives back the message the agent gets. */
const messageFor = async (from: string, to: string): Promise<string> => {
    const user = userEvent.setup();
    const { unmount } = render(viewer());

    await user.click(line(from));
    await user.keyboard("{Shift>}");
    await user.click(line(to));
    await user.keyboard("{/Shift}{Enter}");
    await user.keyboard("Why?");
    await user.click(screen.getByRole("button", { name: ADD }));
    unmount();

    const message = composeDiffComments(useDiffCommentStore.getState().drafts.t1 ?? []);

    useDiffCommentStore.setState({ drafts: {} });

    return message.ok ? message.text : "";
};

describe("HostDiffViewer: side by side", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
        width.mockReturnValue(800);
        useDiffViewStore.setState({ sideBySide: true });
        vi.stubGlobal(
            "ResizeObserver",
            class {
                private readonly notify: () => void;

                public constructor(notify: () => void) {
                    this.notify = notify;
                }

                public observe() {
                    observers.add(this.notify);
                }

                public disconnect() {
                    observers.delete(this.notify);
                }

                public unobserve() {
                    observers.delete(this.notify);
                }
            },
        );
    });

    afterEach(() => {
        width.mockReturnValue(0);
        vi.unstubAllGlobals();
        useDiffViewStore.setState({ sideBySide: false });
        useDiffCommentStore.setState({ drafts: {} });
        useUnfinishedCommentsStore.setState({ boxes: {} });
    });

    it("has each line once, and goes through them in reading order and from side to side", async () => {
        const user = userEvent.setup();

        render(viewer());

        const order = ["first", "old one", "new one", "old two", "new two", "middle", "old three", "new three", "last"];

        expect(screen.getAllByRole("option")).toEqual(order.map((text) => line(text)));

        await user.click(line("first"));

        for (const text of order.slice(1)) {
            await user.keyboard("{ArrowDown}");
            expect(focused()).toBe(line(text));
        }

        await user.keyboard("{ArrowUp}{ArrowLeft}");
        expect(focused()).toBe(line("old three"));
        await user.keyboard("{ArrowLeft}");
        expect(focused()).toBe(line("old three"));
        await user.keyboard("{ArrowRight}");
        expect(focused()).toBe(line("new three"));
    });

    it("selects along the new side, with the removed lines in between", async () => {
        const user = userEvent.setup();

        render(viewer());
        await user.click(line("new two"));
        await user.keyboard("{Shift>}{ArrowUp}{/Shift}");
        expect(selected()).toHaveLength(2);
        expect(screen.getByRole("button", { name: "Comment on lines 2-3" })).toBeDefined();

        await user.keyboard("{Shift>}{ArrowUp}{/Shift}");
        expect(focused()).toBe(line("first"));
        expect(line("old one").getAttribute("aria-selected")).toBe("true");
        expect(line("old two").getAttribute("aria-selected")).toBe("true");
        expect(screen.getByRole("button", { name: "Comment on lines 1-3" })).toBeDefined();
    });

    it("ends a selection on the old side where the removed lines do, and leaves the focus there", async () => {
        const user = userEvent.setup();

        render(viewer());
        await user.click(line("old one"));
        await user.keyboard("{Shift>}{ArrowDown}{ArrowDown}{ArrowDown}{/Shift}");

        expect(focused()).toBe(line("old two"));
        expect(selected()).toHaveLength(2);
        expect(screen.getByRole("button", { name: "Comment on lines 2-3 (removed)" })).toBeDefined();

        // The other side is another selection.
        await user.keyboard("{Shift>}");
        await user.click(line("new one"));
        await user.keyboard("{/Shift}");
        expect(line("new one").getAttribute("aria-selected")).toBe("true");
        expect(selected()).toHaveLength(1);
    });

    it.each([
        ["first", "new three"],
        ["new one", "new two"],
        ["old one", "old two"],
        ["last", "middle"],
    ])("sends the agent the same message for %s to %s as one column does, and finds the lines again", async (from, to) => {
        const beside = await messageFor(from, to);

        useDiffViewStore.setState({ sideBySide: false });

        expect(beside).not.toBe("");
        expect(await messageFor(from, to)).toBe(beside);

        const [comment] = draftFromSent(parseDiffComments(beside)?.comments ?? [], [{ id: "m1", patch: PATCH, paths: ["src/a.ts"] }]);

        useDiffViewStore.setState({ sideBySide: true });
        render(viewer());

        const user = userEvent.setup();

        await user.click(line(from));
        await user.keyboard("{Shift>}");
        await user.click(line(to));
        await user.keyboard("{/Shift}");
        expect(new Set(comment?.range?.lineIds)).toEqual(new Set(selected()));
    });

    it("keeps the selection, the focused line, and an open box with its text when the view changes", async () => {
        const user = userEvent.setup();

        render(viewer());
        await user.click(line("new one"));
        await user.keyboard("{Shift>}{ArrowDown}{/Shift}{Enter}");
        await user.keyboard("half a thou");

        const before = selected();
        const resize = (to: number) =>
            act(() => {
                width.mockReturnValue(to);
                observers.forEach((notify) => notify());
            });

        resize(400);
        expect(screen.getAllByText("first", { exact: false })).toHaveLength(1);
        expect(selected()).toEqual(before);
        expect(focused()).toBe(screen.getByRole("textbox"));
        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("half a thou");

        await user.click(line("new two"));
        resize(800);
        expect(screen.getAllByText("first", { exact: false })).toHaveLength(2);
        expect(focused()).toBe(line("new two"));

        await user.click(screen.getByRole("button", { name: "Side by side, where there is room" }));
        expect(screen.getAllByText("first", { exact: false })).toHaveLength(1);
        expect(selected()).toHaveLength(1);
        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("half a thou");
    });

    it("starts at the file it was opened for", async () => {
        render(<Alone comment={{ messageId: "m1", threadId: "t1" }} focusPath="src/a.ts" patch={PATCH} />);

        await waitFor(() => expect(focused()).toBe(screen.getByRole("region", { name: "Changes to src/a.ts" })));
    });

    it("puts a read-only diff side by side too, with its keys", async () => {
        const user = userEvent.setup();

        render(<Alone patch={PATCH} />);
        expect(screen.getAllByText("first", { exact: false })).toHaveLength(2);

        await user.tab();
        await user.keyboard("j");
        expect(focused()).toBe(screen.getByRole("group", { name: "Change: @@ -1,6 +1,6 @@" }));
    });
});
