/** Searching the diffs of an agent's replies: what it opens, where it goes, and what it leaves as it was. */

import { composeDiffComments } from "@neore/client-runtime";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import { useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";

import { searchedFilesOf } from "./agent-diff-search";
import HostChanges from "./host-changes";
import ReviewFollowUp from "./review-follow-up";

const harness = vi.hoisted(() => {
    return { messages: [] as unknown[], viewer: "owner" };
});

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
vi.mock("@lingui/core/macro", () => {
    return { plural: (value: number, { one, other }: { one: string; other: string }) => (value === 1 ? one : other).split("#").join(String(value)) };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: harness.viewer } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { isStreaming: false, messages: harness.messages };
        },
        useChatThread: () => {
            return { thread: { runner: "host", userId: "owner" }, threadId: "t1" };
        },
    };
});
vi.mock("./use-turn-state", () => {
    return { default: () => "ended", TURN_SETTLE_MS: 0 };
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

const filePatch = (path: string, ...lines: string[]): string => [`--- a/${path}`, `+++ b/${path}`, ...lines, ""].join("\n");
const A = filePatch("src/a.ts", "@@ -1,2 +1,3 @@", " const total = 1;", "+const Total = 2;", " end");
const B = filePatch("src/b.ts", "@@ -5,2 +5,2 @@", " five", "-old total", "+new sum", "@@ -20,1 +20,1 @@", "-moved total", "+  moved total");

const SEARCH = { name: "Search in the diffs" };
const SAYS = /of 5 matches in 2 files/u;
const ADD = /^Add/u;
const line = (name: RegExp) => screen.getByRole("option", { name });
const TOTAL = /^Line 2, added: \+const Total = 2;$/u;

const FIVE = /^Line 5, unchanged/u;
const MOVED = /^Line 20, removed: -moved total$/u;
const NO_DIFF = /1 file has no diff to search\./u;
const NO_REPLY = /The diff of 1 reply is not available, so it is not searched\./u;
const THIRD = /^Reply 3/u;
// eslint-disable-next-line testing-library/no-node-access -- focus placement is what these tests assert
const focused = () => document.activeElement;

const openTurn = async (user: ReturnType<typeof userEvent.setup>, patch = A + B, commentable = true) => {
    render(
        <HostChanges
            changes={{
                files: [
                    { added: 1, path: "src/a.ts", removed: 0 },
                    { added: 2, path: "src/b.ts", removed: 2 },
                ],
                patch,
            }}
            {...(commentable && { messageId: "m1", threadId: "t1" })}
        />,
    );
    await user.click(screen.getByRole("button", { name: "Open diff" }));
    await screen.findByRole("dialog");
};
const openSearch = async (user: ReturnType<typeof userEvent.setup>, query: string) => {
    await user.click(screen.getByRole("button", SEARCH));
    await user.type(screen.getByRole("textbox", SEARCH), query);
};
const status = () => within(screen.getByRole("search")).getByRole("status").textContent;

describe("searching an agent's diffs", () => {
    beforeEach(() => {
        vi.stubGlobal("ResizeObserver", InertResizeObserver);
        Element.prototype.scrollIntoView = vi.fn();
        harness.viewer = "owner";
        useDiffViewStore.setState({ hideWhitespace: false, sideBySide: false });
        useDiffCommentStore.setState({ drafts: {} });
        useUnfinishedCommentsStore.setState({ boxes: {} });
    });

    it.each([
        ["commented on", true],
        ["only read", false],
    ])("numbers the lines as the diff that is %s does", (_, isCommentable) => {
        const [first, second] = searchedFilesOf([{ diffKey: "m1", patch: `diff --git a/src/a.ts b/src/a.ts\n${A}${B}` }], isCommentable, "");

        expect([first?.key, first?.path, second?.key, second?.path]).toEqual(["m1:0", "src/a.ts", "m1:1", "src/b.ts"]);
        expect(second?.patch?.split("\n").at(-1)).toBe("+  moved total");
    });

    describe("in the changes of a turn", () => {
        it("says how many there are, goes to them, and leaves the list at the line it went to", async () => {
            const user = userEvent.setup();

            await openTurn(user);
            await openSearch(user, "total");
            await waitFor(() => expect(status()).toBe("5 matches in 2 files"));

            await user.keyboard("{Enter}{Enter}");
            expect(status()).toContain("2 of 5 matches in 2 files");
            expect(status()).toContain("src/a.ts, line 2: const Total = 2;");
            expect(focused()).toBe(screen.getByRole("textbox", SEARCH));

            await user.keyboard("{Escape}");
            expect(screen.queryByRole("search")).toBeNull();
            expect(screen.getByRole("dialog")).toBeTruthy();
            expect(focused()).toBe(line(TOTAL));
            expect(line(TOTAL).tabIndex).toBe(0);
            expect(screen.queryAllByRole("option", { selected: true })).toEqual([]);

            await user.keyboard("{Escape}");
            await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        });

        it("leaves the list at the line also when its own button closes it", async () => {
            const user = userEvent.setup();

            await openTurn(user);
            await openSearch(user, "const total = 2");
            await user.keyboard("{Enter}");
            await user.click(screen.getByRole("button", SEARCH));
            expect(screen.queryByRole("search")).toBeNull();
            expect(line(TOTAL).tabIndex).toBe(0);
        });

        it("closes before the dialog for Escape on a line as well, and the focus stays there", async () => {
            const user = userEvent.setup();

            await openTurn(user);
            await openSearch(user, "total");
            line(TOTAL).focus();
            await user.keyboard(" {Escape}");
            // The line's own selection is the first to go.
            expect(screen.queryAllByRole("option", { selected: true })).toEqual([]);
            expect(screen.getByRole("search")).toBeTruthy();
            await user.keyboard("{Escape}");
            expect(screen.queryByRole("search")).toBeNull();
            expect(focused()).toBe(line(TOTAL));
            await user.keyboard("{Escape}");
            await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        });

        it("keeps a selection, a comment being written and the message to the agent as they were", async () => {
            const user = userEvent.setup();

            await openTurn(user);
            await user.click(line(FIVE));
            await user.keyboard("{Shift>}{ArrowDown}{/Shift}{Enter}");
            await user.keyboard("Why?");

            const before = useUnfinishedCommentsStore.getState().boxes;

            await openSearch(user, "total");
            await user.keyboard("{Enter}{Enter}{Enter}{Enter}");
            expect(status()).toMatch(SAYS);
            await user.click(screen.getByRole("button", { name: "Close search" }));
            expect(useUnfinishedCommentsStore.getState().boxes).toEqual(before);
            expect(screen.getAllByRole("option", { selected: true }).map((option) => option.textContent)).toEqual([" five", "-old total"]);
            expect(screen.getByDisplayValue("Why?")).toBeTruthy();

            await user.click(screen.getByRole("button", { name: ADD }));

            const message = composeDiffComments(useDiffCommentStore.getState().drafts.t1 ?? []);

            expect(message.ok && message.text).toContain("Comment 1 on src/b.ts, lines 5:\n```diff\n@@ -5,2 +5,2 @@\n five\n-old total\n```\nWhy?");
        });

        it("shows a line that was hidden as a whitespace change", async () => {
            const user = userEvent.setup();

            useDiffViewStore.setState({ hideWhitespace: true });
            await openTurn(user);
            expect(screen.queryByRole("option", { name: MOVED })).toBeNull();
            await openSearch(user, "moved total");
            await user.keyboard("{Enter}");
            expect(status()).toContain("src/b.ts, old file, line 20");
            await user.keyboard("{Escape}");
            expect(focused()).toBe(line(MOVED));
        });

        it("names a file that has no lines to search", async () => {
            const user = userEvent.setup();

            await openTurn(user, `--- /dev/null\n+++ b/empty.ts\n${A}`);
            await openSearch(user, "total");
            expect(within(screen.getByRole("search")).getByText(NO_DIFF)).toBeTruthy();
        });

        it("works the same where the diff is only read", async () => {
            const user = userEvent.setup();

            await openTurn(user, A + B, false);
            await openSearch(user, "total");
            await user.keyboard("{Enter}{Enter}{Enter}");
            expect(status()).toContain("3 of 5 matches in 2 files");
            expect(status()).toContain("src/b.ts, old file, line 6: old total");
            await user.keyboard("{Escape}");
            expect(focused()).toBe(screen.getByRole("group", { name: "Changes to src/b.ts" }));
            expect(screen.getByRole("dialog")).toBeTruthy();
        });

        it("does not offer to find a file among a few", async () => {
            await openTurn(userEvent.setup());
            expect(screen.queryByRole("combobox")).toBeNull();
        });

        it("finds a file among many, and goes to it", async () => {
            const user = userEvent.setup();
            const paths = Array.from({ length: 12 }, (_, index) => `src/part-${String(index)}.ts`);

            await openTurn(user, paths.map((path) => filePatch(path, "@@ -1,1 +1,1 @@", "-a", "+b")).join(""));
            await user.type(screen.getByRole("combobox", { name: "Find a file" }), "part-7{Enter}");
            await waitFor(() => expect(focused()).toBe(screen.getByRole("region", { name: "Changes to src/part-7.ts" })));
        });
    });

    describe("in the changes since a review", () => {
        const reply = (id: string, text: string, patch: unknown) => {
            return {
                hostChanges: { files: [{ added: 1, path: "src/a.ts", removed: 0 }], patch },
                id,
                parts: [{ text, type: "text" }],
                role: "assistant",
                status: "success",
                text,
            };
        };

        const openLater = async (user: ReturnType<typeof userEvent.setup>) => {
            const review = composeDiffComments([{ id: "c1", messageId: "m0", path: "src/a.ts", text: "Why?" }]);
            const text = review.ok ? review.text : "";

            harness.messages = [
                { id: "review", parts: [{ text, type: "text" }], role: "user", status: "success", text },
                reply("r1", "First", A),
                reply("r2", "Second", { tooLarge: true }),
                reply("r3", "Third", B),
            ];
            render(<ReviewFollowUp message={harness.messages[0] as never} />);
            await user.click(screen.getByRole("button", { name: "Open later changes" }));
            await screen.findByRole("dialog");
        };

        it.each(["owner", "guest"])("finds a line in a reply that was never opened, says which reply it is, and opens it (%s)", async (viewer) => {
            const user = userEvent.setup();

            harness.viewer = viewer;
            await openLater(user);

            const third = screen.getByRole("button", { name: THIRD });

            expect(third.getAttribute("aria-expanded")).toBe("false");
            await openSearch(user, "total");
            await waitFor(() => expect(status()).toBe("5 matches in 2 files"));
            expect(within(screen.getByRole("search")).getByText(NO_REPLY)).toBeTruthy();
            expect(third.getAttribute("aria-expanded")).toBe("false");

            await user.keyboard("{Enter}{Enter}{Enter}");
            expect(status()).toContain("Reply 3: src/b.ts, old file, line 6: old total");
            expect(third.getAttribute("aria-expanded")).toBe("true");

            // Closed again, it opens again for the next one.
            await user.click(third);
            expect(third.getAttribute("aria-expanded")).toBe("false");
            await user.click(screen.getByRole("button", { name: "Next match" }));
            expect(third.getAttribute("aria-expanded")).toBe("true");

            await user.keyboard("{Escape}");
            expect(screen.queryByRole("search")).toBeNull();
            expect(screen.getByRole("dialog")).toBeTruthy();
            expect(focused()).toBe(viewer === "owner" ? line(MOVED) : screen.getByRole("group", { name: "Changes to src/b.ts" }));
        });
    });
});
