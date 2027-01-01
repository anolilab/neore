/** Choosing several lines for a comment, by every way there is, and that exactly the marked ones are saved. */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffViewStore } from "../lib/diff-view-store";
import ReviewDiff from "./review-diff";

const { saveComment } = vi.hoisted(() => {
    return {
        saveComment: vi.fn(async () => {
            return { status: "ok" };
        }),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => <>{(value === 1 ? one : other).split("#").join(String(value))}</>,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: String.raw, plural: String };
});

vi.mock("../lib/use-review", () => {
    return {
        useDraftMutations: () => {
            return { deleteComment: { mutateAsync: vi.fn() }, saveComment: { mutateAsync: saveComment } };
        },
        useReviewActions: () => {
            return { reply: { mutateAsync: vi.fn() }, resolve: { isPending: false, mutateAsync: vi.fn() } };
        },
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

beforeEach(() => {
    saveComment.mockClear();
    useDiffViewStore.setState({ hideWhitespace: false });
    Object.defineProperty(globalThis, "matchMedia", {
        configurable: true,
        value: (query: string) => {
            return { addEventListener: () => {}, matches: false, media: query, removeEventListener: () => {} };
        },
        writable: true,
    });
});

const HEAD = "b".repeat(40);
const NATIVE = { degradation: "none", supported: true };
// One hunk of unchanged, removed and added lines, and a second one.
const PATCH = "@@ -10,4 +10,5 @@\n top\n-old eleven\n-old twelve\n+new eleven\n+new twelve\n+new thirteen\n end\n@@ -40,1 +41,1 @@\n far\n";
const ONE_FILE = /cannot share a comment/u;
const NEW_FILE = /^New file, line/u;
const ONE_BLOCK = /covers lines of one block/u;
const PRESS_OTHER_END = /press the comment button of the line at the other end/u;
const HIDDEN = /hidden/u;
const COMMENT = /^Comment on line/u;
const UNSAVED_RANGE = /^Your unsaved comment on lines 11 to 13/u;
const RANGE_BOX = /^Comment on lines/u;

const diff = (over: Partial<Parameters<typeof ReviewDiff>[0]> = {}) => (
    <ReviewDiff
        address={{ number: 7, repository: "octo/hello" }}
        baseBranch="main"
        baseSha="s"
        capabilities={{ groups: { review: { lineComments: NATIVE, rangeComments: NATIVE } } } as never}
        draftComments={[]}
        draftCommitId={HEAD}
        headSha={HEAD}
        hostLabel="GitHub"
        locked={false}
        patch={PATCH}
        patchBase="main"
        patchBaseSha="s"
        patchSha={HEAD}
        path="src/a.ts"
        pullUrl="https://github.com/octo/hello/pull/7"
        threads={[]}
        {...over}
    />
);

/** The rows that show a line: its own, and side by side also the second copy of an unchanged one. The marked words split its text up. */
const rowsOf = (text: string): HTMLElement[] =>
    screen.getAllByText(
        (_content, element) =>
            element instanceof HTMLElement && (element.dataset.lineRow !== undefined || element.dataset.side !== undefined) && element.textContent === text,
    );

const rowOf = (text: string): HTMLElement => rowsOf(text).find((row) => row.dataset.lineRow !== undefined) as HTMLElement;

/** Two lines can share a number, so a comment button is named by the text of its row. */
const buttonOf = (text: string): HTMLElement => within(rowOf(text)).getByRole("button", { name: COMMENT });

const LINES = [" top", "-old eleven", "-old twelve", "+new eleven", "+new twelve", "+new thirteen", " end", " far"];

/** The texts of the rows marked as chosen. */
const marked = (): string[] => LINES.filter((text) => rowsOf(text).some((row) => row.classList.contains("from-primary/10")));

// eslint-disable-next-line testing-library/no-node-access -- which control holds the focus is what is asserted
const isFocused = (element: HTMLElement): boolean => document.activeElement === element;

const drag = (from: string, over: string[]) => {
    fireEvent.pointerDown(buttonOf(from), { button: 0, buttons: 1, pointerType: "mouse" });

    for (const text of over) {
        fireEvent.pointerOver(rowOf(text), { buttons: 1, pointerType: "mouse" });
    }
};

const letGo = () => {
    fireEvent.pointerUp(globalThis as never, { button: 0, pointerType: "mouse" });
};

const save = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.type(screen.getByRole("textbox"), "why?");
    await user.click(screen.getByRole("button", { name: "Add to review" }));
    await waitFor(() => expect(saveComment).toHaveBeenCalledTimes(1));
};

describe("a comment on several lines", () => {
    it("is chosen by a drag from a comment button, marked on the way, and saved on exactly those lines", async () => {
        const user = userEvent.setup();

        render(diff());
        drag("+new eleven", ["+new twelve", "+new thirteen"]);
        expect(marked()).toEqual(["+new eleven", "+new twelve", "+new thirteen"]);
        letGo();

        expect(isFocused(screen.getByRole("textbox", { name: "Comment on lines 11 to 13" }))).toBe(true);
        expect(marked()).toEqual(["+new eleven", "+new twelve", "+new thirteen"]);
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ commitId: HEAD, line: 13, path: "src/a.ts", side: "new", startLine: 11 }));
    });

    it("takes a drag upwards, over the removed lines, and leaves those out", async () => {
        const user = userEvent.setup();

        render(diff());
        drag("+new eleven", ["-old twelve", " top"]);
        letGo();
        expect(marked()).toEqual([" top", "+new eleven"]);
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ line: 11, side: "new", startLine: 10 }));
    });

    it("takes a drag up the old column, over the copy of an unchanged line", async () => {
        const user = userEvent.setup();

        render(diff({ isSideBySide: true }));
        fireEvent.pointerDown(buttonOf("-old eleven"), { button: 0, buttons: 1, pointerType: "mouse" });
        fireEvent.pointerOver(rowsOf(" top").find((row) => row.dataset.side === "old") as HTMLElement, { buttons: 1, pointerType: "mouse" });
        letGo();
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ line: 11, side: "old", startLine: 10 }));
    });

    it("stops a drag at the edge of the hunk and says why once it is let go", () => {
        render(diff());
        drag("+new thirteen", [" end", " far"]);
        expect(screen.queryByText(ONE_BLOCK)).toBeNull();
        letGo();

        expect(screen.getByRole("textbox", { name: "Comment on lines 13 to 14" })).toBeTruthy();
        expect(screen.getAllByText(ONE_BLOCK).length).toBeGreaterThan(0);
    });

    it("does not start by a finger, which scrolls", () => {
        render(diff());
        fireEvent.pointerDown(buttonOf("+new eleven"), { button: 0, buttons: 1, pointerType: "touch" });
        fireEvent.pointerOver(rowOf("+new twelve"), { buttons: 1, pointerType: "touch" });
        letGo();

        expect(marked()).toEqual([]);
        expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("drops a drag on Escape", async () => {
        const user = userEvent.setup();

        render(diff());
        drag("+new eleven", ["+new twelve"]);
        await user.keyboard("{Escape}");
        letGo();

        expect(marked()).toEqual([]);
        expect(screen.queryByRole("textbox")).toBeNull();
    });

    it("is chosen with the keyboard alone: Shift with the arrows, then Enter", async () => {
        const user = userEvent.setup();

        render(diff());
        buttonOf("-old eleven").focus();
        await user.keyboard("{Shift>}{ArrowDown}{/Shift}");

        // The button the focus is on now names the lines, so a screen reader says them.
        expect(isFocused(screen.getByRole("button", { name: "Comment on lines 11 to 12" }))).toBe(true);
        expect(screen.getAllByRole("status").map((region) => region.textContent)).toContain("Comment on lines 11 to 12");
        expect(marked()).toEqual(["-old eleven", "-old twelve"]);

        // Only added lines and an unchanged one follow: none of them can end a comment that starts at a removed line.
        await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
        expect(screen.getAllByText(ONE_FILE).length).toBeGreaterThan(0);

        await user.keyboard("{Enter}");
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ line: 12, side: "old", startLine: 11 }));
    });

    it("lets a choice made with the keys go on Escape, or when the focus goes elsewhere", async () => {
        const user = userEvent.setup();

        render(diff());
        buttonOf("+new eleven").focus();
        await user.keyboard("{Shift>}{ArrowDown}{/Shift}{Escape}");
        expect(marked()).toEqual([]);

        await user.keyboard("{Shift>}{ArrowDown}{/Shift}");
        expect(marked()).toEqual(["+new twelve", "+new thirteen"]);
        await user.tab();
        expect(marked()).toEqual([]);
    });

    it("grows an open comment with Shift and a press, and keeps its text", async () => {
        const user = userEvent.setup();

        render(diff());
        await user.click(buttonOf("+new eleven"));
        await user.type(screen.getByRole("textbox", { name: "Comment on line 11" }), "half a thought");
        await user.keyboard("{Shift>}");
        await user.click(buttonOf("+new thirteen"));
        await user.keyboard("{/Shift}");

        const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Comment on lines 11 to 13" });

        expect(box.value).toBe("half a thought");
        expect(isFocused(box)).toBe(true);
    });

    it("needs neither a drag nor a key: the box's own button makes the next press the other end", async () => {
        const user = userEvent.setup();

        render(diff());
        await user.click(buttonOf("+new thirteen"));
        await user.click(screen.getByRole("button", { name: "Comment on several lines" }));
        expect(screen.getByText(PRESS_OTHER_END)).toBeTruthy();

        // A line of the other file is refused, and the choice goes on.
        await user.click(buttonOf("-old eleven"));
        expect(screen.getAllByText(ONE_FILE).length).toBeGreaterThan(0);

        await user.click(buttonOf("+new eleven"));
        expect(screen.getByRole("textbox", { name: "Comment on lines 11 to 13" })).toBeTruthy();
        expect(screen.queryByText(PRESS_OTHER_END)).toBeNull();
        expect(screen.queryByText(ONE_FILE)).toBeNull();
    });

    it("goes back to one line with a plain press on it", async () => {
        const user = userEvent.setup();

        render(diff());
        drag("+new eleven", ["+new twelve"]);
        letGo();
        await user.click(buttonOf("+new twelve"));

        expect(screen.getByRole("textbox", { name: "Comment on line 12" })).toBeTruthy();
        expect(marked()).toEqual(["+new twelve"]);
    });

    it("is not offered where the host does not take one", async () => {
        const user = userEvent.setup();

        render(diff({ capabilities: { groups: { review: { lineComments: NATIVE } } } as never }));
        drag("+new eleven", ["+new twelve"]);
        letGo();
        await user.click(buttonOf("+new eleven"));

        expect(screen.getByRole("textbox", { name: "Comment on line 11" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Comment on several lines" })).toBeNull();
    });

    it("is kept apart, with its lines named, once another patch no longer shows them all", () => {
        const { rerender } = render(diff());

        drag("+new eleven", ["+new thirteen"]);
        letGo();
        rerender(diff({ patch: PATCH.replace("+new eleven", "+another eleven") }));

        expect(rowOf("+new twelve").classList.contains("from-primary/10")).toBe(false);
        expect(screen.getByText(UNSAVED_RANGE)).toBeTruthy();
        expect(screen.getByRole("textbox", { name: RANGE_BOX })).toBeTruthy();
    });

    it("says the place of an open comment once, side by side", async () => {
        const user = userEvent.setup();

        render(diff({ isSideBySide: true }));
        await user.click(buttonOf("+new thirteen"));
        expect(screen.getByRole("group", { name: "New file, line 13" })).toBeTruthy();

        await user.keyboard("{Shift>}");
        await user.click(buttonOf("+new eleven"));
        await user.keyboard("{/Shift}");
        expect(screen.getAllByText(NEW_FILE).map((place) => place.textContent)).toEqual(["New file, lines 11 to 13"]);
        expect(screen.getByRole("group", { name: "New file, line 13" })).toBeTruthy();
    });

    it("names the lines of a pending comment and of a conversation, and marks them on their own side only", () => {
        const thread = {
            canResolve: false,
            canUnresolve: false,
            comments: [],
            id: "t1",
            isOutdated: false,
            isResolved: false,
            line: 12,
            path: "src/a.ts",
            side: "old" as const,
            startLine: 10,
        };

        render(
            diff({
                draftComments: [{ body: "note", id: "c1", line: 13, path: "src/a.ts", side: "new", startLine: 12 }],
                isSideBySide: true,
                threads: [thread],
            }),
        );

        expect(screen.getAllByText(NEW_FILE).map((place) => place.textContent)).toEqual(["New file, lines 12 to 13"]);
        expect(screen.getByText("Old file, lines 10 to 12")).toBeTruthy();

        const barred = (text: string) => rowsOf(text).map((row) => [row.dataset.side, row.classList.contains("before:border-primary/50")]);

        expect(barred(" top")).toEqual([
            ["old", true],
            ["new", false],
        ]);
        expect(barred("-old twelve")).toEqual([["old", true]]);
        expect(barred("+new eleven")).toEqual([["new", false]]);
        expect(barred("+new thirteen")).toEqual([["new", true]]);
    });
});

describe("with whitespace changes hidden", () => {
    const SPACED = ["@@ -1,6 +1,6 @@", " top", "-one", "-two", "-was", "+  one", "+  two", "+is", " end"].join("\n");
    const texts = (): string[] =>
        screen.getAllByText((_content, element) => element instanceof HTMLElement && element.dataset.lineRow !== undefined).map((row) => row.textContent ?? "");

    beforeEach(() => {
        useDiffViewStore.setState({ hideWhitespace: true });
    });

    it("draws a re-spaced line once, unchanged, and a comment on it lands on the line of the new file", async () => {
        const user = userEvent.setup();

        render(diff({ patch: SPACED }));
        expect(texts()).toEqual(["@@ -1,6 +1,6 @@", " top", "   one", "   two", "-was", "+is", " end"]);

        await user.click(buttonOf("   two"));
        // While its box is open the line is as the patch has it.
        expect(texts().slice(2)).toEqual(["   one", "-two", "-was", "+  two", "+is", " end"]);
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ line: 3, side: "new", startLine: null }));
    });

    it("keeps the rows still under a drag, and saves exactly the lines it covers", async () => {
        const user = userEvent.setup();

        render(diff({ patch: SPACED }));
        drag("   one", ["   two", "+is"]);
        expect(texts()).toHaveLength(7);
        letGo();
        expect(texts()).toEqual(SPACED.split("\n"));
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ line: 4, side: "new", startLine: 2 }));
    });

    it("reaches a hidden removed line with the keys, which shows it", async () => {
        const user = userEvent.setup();

        render(diff({ patch: SPACED }));
        buttonOf("-was").focus();
        await user.keyboard("{Shift>}{ArrowUp}{/Shift}");

        expect(isFocused(buttonOf("-two"))).toBe(true);
        await user.keyboard("{Enter}");
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ line: 4, side: "old", startLine: 3 }));
    });

    it("takes a drag up the old column over a re-spaced line as the line it was", async () => {
        const user = userEvent.setup();

        render(diff({ isSideBySide: true, patch: SPACED }));
        fireEvent.pointerDown(buttonOf("-was"), { button: 0, buttons: 1, pointerType: "mouse" });
        fireEvent.pointerOver(rowsOf("   one").find((row) => row.dataset.side === "old") as HTMLElement, { buttons: 1, pointerType: "mouse" });
        letGo();
        await save(user);
        expect(saveComment).toHaveBeenCalledWith(expect.objectContaining({ line: 4, side: "old", startLine: 2 }));
    });

    it("shows the lines of a pending comment and of a conversation, on either side", () => {
        const thread = {
            canResolve: false,
            canUnresolve: false,
            comments: [],
            id: "t1",
            isOutdated: false,
            isResolved: true,
            line: 2,
            path: "src/a.ts",
            side: "old" as const,
            startLine: null,
        };

        render(
            diff({ draftComments: [{ body: "note", id: "c1", line: 3, path: "src/a.ts", side: "new", startLine: null }], patch: SPACED, threads: [thread] }),
        );

        expect(texts()).toEqual(SPACED.split("\n"));
        expect(screen.queryByText(HIDDEN)).toBeNull();
    });
});
