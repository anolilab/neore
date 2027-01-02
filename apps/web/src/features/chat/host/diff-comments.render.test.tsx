// @vitest-environment jsdom

/**
 * Commenting on a host turn's diff: selecting lines with the keyboard, the labelled comment box, the draft and its
 * count, and the one send that goes through the host composer's own path.
 */

import { MAX_DRAFT_COMMENTS, parsePatchFiles, rangeOf } from "@neore/client-runtime";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        /** Everything that left the page: sends, and any procedure call other than a read. */
        calls: [] as [string, unknown][],
        data: {} as Record<string, unknown>,
        sendResults: [] as ({ error: string; ok: false } | { ok: true })[],
        /** Words a test wants translated: `t` answers a message that is exactly one of these keys with its value. */
        translations: {} as Record<string, string>,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).split("#").join(String(value)),
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray, ...values: unknown[]) => {
                    const message = String.raw({ raw: strings }, ...values);

                    return harness.translations[message] ?? message;
                },
            };
        },
    };
});

// Asks the computer about one block of the diff, over the chat and the backend: neither is here (`block-undo.stories.tsx`).
vi.mock("@/features/chat/checkpoints/block-undo", () => {
    return { BlockUndoProvider: ({ children }: { children: unknown }) => children };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});

vi.mock("@/features/chat/host/host-send", () => {
    return {
        sendHostMessage: vi.fn(async (input: unknown) => {
            harness.calls.push(["send", input]);

            return harness.sendResults.shift() ?? { ok: true };
        }),
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const node = (path: string[]): object =>
        new Proxy(
            {},
            {
                get: (_target, key) => {
                    if (key === "queryOptions") {
                        return (args: unknown) => {
                            return { queryFn: async () => harness.data[path.join(".")] ?? null, queryKey: [path.join("."), args] };
                        };
                    }

                    if (key === "mutationOptions") {
                        return () => {
                            return {
                                mutationFn: async (args: unknown) => {
                                    harness.calls.push([path.join("."), args]);

                                    return {};
                                },
                            };
                        };
                    }

                    return node([...path, String(key)]);
                },
            },
        );

    return { useCRPC: () => node([]) };
});

// The dialog's scroll area measures itself; jsdom has no layout.
/* eslint-disable class-methods-use-this -- an inert stand-in */
class InertResizeObserver {
    public disconnect(): void {}

    public observe(): void {}

    public unobserve(): void {}
}
/* eslint-enable class-methods-use-this */

const { useDiffCommentStore } = await import("@/features/chat/host/diff-comments-store");
const { useUnfinishedCommentsStore } = await import("@/features/chat/host/unfinished-comments-store");
const { default: HostChanges } = await import("@/features/chat/thread/host-changes");
const { default: DiffCommentsDraft } = await import("@/features/chat/host/diff-comments-draft");

const PATCH = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -3,3 +3,4 @@", " keep one", "-old line", "+new line", "+another new line", " keep two", ""].join("\n");

const FILES = [
    { added: 2, path: "src/a.ts", removed: 1 },
    { added: 4, path: "b.md", removed: 0 },
];

const mount = (patch: string | { tooLarge: true }) =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <HostChanges changes={{ files: FILES, patch }} messageId="m1" threadId="thread-1" />
            <DiffCommentsDraft takesFocus threadId="thread-1" />
        </QueryClientProvider>,
    );

const TWO_HUNKS = ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1,1 +1,2 @@", " one", "+two", "@@ -20,2 +21,1 @@", "-gone", " twenty", ""].join("\n");
const TWO = /\+two$/u;
const GONE = /-gone$/u;
const TWENTY = / twenty$/u;
const ONE = / one$/u;
const REMOVED_WORD = /\(removed\)/u;
const B_TEXT = /\+text$/u;
const NEW_LINE = /\+new line$/u;
const ANOTHER_LINE = /\+another new line$/u;

/** Selects the "+new line" and "+another new line" lines with the keyboard and writes a comment on them. */
const commentOnTwoLines = async (text: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Open diff" }));

    const first = await screen.findByRole("option", { name: NEW_LINE });

    act(() => first.focus());
    fireEvent.keyDown(first, { key: " " });
    fireEvent.keyDown(first, { key: "ArrowDown", shiftKey: true });
    fireEvent.keyDown(screen.getByRole("option", { name: ANOTHER_LINE }), { key: "Enter" });

    const box = await screen.findByLabelText("Comment on src/a.ts, lines 4-5");

    fireEvent.change(box, { target: { value: text } });
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
};

beforeEach(() => {
    vi.stubGlobal("ResizeObserver", InertResizeObserver);
    Element.prototype.getAnimations = () => [];
    harness.calls = [];
    harness.sendResults = [];
    harness.translations = {};
    harness.data = { "acp.functions.getHostSession": { status: "idle" } };
    useDiffCommentStore.setState({ drafts: {} });
    useUnfinishedCommentsStore.setState({ boxes: {} });
});

describe("commenting on a turn's diff", () => {
    it("selects a range with the keyboard, labels the box with its file and lines, and drafts the comment", async () => {
        mount(PATCH);
        await commentOnTwoLines("Why two lines?");

        expect(useDiffCommentStore.getState().drafts["thread-1"]).toEqual([
            {
                id: expect.any(String),
                messageId: "m1",
                path: "src/a.ts",
                range: { from: 4, hunk: "@@ -3,3 +3,4 @@", lineIds: ["line-5", "line-6"], quoted: ["+new line", "+another new line"], side: "new", to: 5 },
                text: "Why two lines?",
            },
        ]);
        const statuses = await screen.findAllByRole("status");

        expect(statuses.some((node) => node.textContent === "1 comment ready to send to the agent")).toBe(true);
    });

    it("comments on the focused line, not on a selection the focus has left", async () => {
        const user = userEvent.setup();

        mount(PATCH);
        await user.click(screen.getByRole("button", { name: "Open diff" }));

        const first = await screen.findByRole("option", { name: NEW_LINE });

        act(() => first.focus());
        act(() => {
            first.focus();
        });
        await user.keyboard(" ");
        act(() => {
            first.focus();
        });
        await user.keyboard("{ArrowDown}");
        act(() => {
            screen.getByRole("option", { name: ANOTHER_LINE }).focus();
        });
        await user.keyboard("{Enter}");

        expect(await screen.findByLabelText("Comment on src/a.ts, lines 5")).toBeDefined();
    });

    it("only selects lines of one file, and never a header or hunk line", async () => {
        const user = userEvent.setup();

        mount(PATCH);
        await user.click(screen.getByRole("button", { name: "Open diff" }));

        const options = await screen.findAllByRole("option");

        expect(options.map((option) => option.textContent)).toEqual([" keep one", "-old line", "+new line", "+another new line", " keep two"]);
    });

    it("sends the comments as one message through the host send, and clears the draft only once it is accepted", async () => {
        const user = userEvent.setup();

        mount(PATCH);
        await commentOnTwoLines("Why two lines?");
        harness.sendResults = [{ error: "offline", ok: false }];

        const draft = within(screen.getByRole("region", { name: "Comments for the agent" }));

        await user.click(draft.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(1));
        // Refused: the comments are all still there.
        await waitFor(() => expect((draft.getByRole("button", { name: "Send to agent" }) as HTMLButtonElement).disabled).toBe(false));
        expect(useDiffCommentStore.getState().drafts["thread-1"]).toHaveLength(1);

        await user.click(draft.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(2));
        await waitFor(() => expect(useDiffCommentStore.getState().drafts["thread-1"]).toBeUndefined());

        const sent = harness.calls.map(([, input]) => input as { requestId: string; text: string; threadId: string });
        const [first, second] = sent;

        // The same comments are the same message: a retry finds the first try instead of starting a second turn.
        expect(second?.requestId).toBe(first?.requestId);
        expect(second?.threadId).toBe("thread-1");
        expect(second?.text).toContain("Comment 1 on src/a.ts, lines 4-5:\n```diff\n@@ -3,3 +3,4 @@\n+new line\n+another new line\n```\nWhy two lines?");
        // Nothing but the host send left the page: no procedure, no other request.
        expect(harness.calls.map(([name]) => name)).toEqual(["send", "send"]);
    });

    it("writes the message the phone app writes for the same comments, letter by letter", async () => {
        const { add } = useDiffCommentStore.getState();
        const lines = parsePatchFiles(PATCH)[0]?.lines ?? [];

        act(() => {
            add("thread-1", { messageId: "m1", path: "src/a.ts", range: rangeOf(lines.slice(3, 5)), text: "Use one name.\nNot two." });
            add("thread-1", { messageId: "m1", path: "src/a.ts", range: rangeOf(lines.slice(2, 3)), text: "Why?" });
            add("thread-1", { messageId: "m1", path: "b.md", text: "Split this file" });
        });
        mount(PATCH);
        await userEvent.click(screen.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(1));

        // `apps/mobile/src/chat/agent-changes/diff-comments-store.test.ts` pins the phone's message to the same text.
        expect((harness.calls[0]?.[1] as { text: string }).text).toBe(
            [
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
            ].join("\n"),
        );
    });

    it("sends a reopened review in place of the earlier message, or as a new one when the person says so", async () => {
        const reopen = () => {
            act(() => {
                useDiffCommentStore.getState().reopen("thread-1", "review-1", [{ messageId: "m1", path: "a.md", text: "again" }]);
            });
        };

        mount(PATCH);
        reopen();

        const region = screen.getByRole("region", { name: "Comments for the agent" });
        const draft = within(region);

        // eslint-disable-next-line testing-library/no-node-access -- focus is a property of the document, not of a queried node
        expect(document.activeElement).toBe(region);
        await userEvent.click(draft.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(1));
        expect(harness.calls[0]?.[1]).toMatchObject({ fromMessageId: "review-1" });
        await waitFor(() => expect(useDiffCommentStore.getState().editing).toEqual({}));

        reopen();
        await userEvent.click(draft.getByRole("button", { name: "Send as a new message" }));
        await userEvent.click(draft.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(2));
        expect(harness.calls[1]?.[1]).not.toHaveProperty("fromMessageId");
    });

    it("keeps a comment added while the send was in flight", async () => {
        const user = userEvent.setup();

        mount(PATCH);
        await commentOnTwoLines("first");

        const { add } = useDiffCommentStore.getState();
        const draft = within(screen.getByRole("region", { name: "Comments for the agent" }));

        await user.click(draft.getByRole("button", { name: "Send to agent" }));
        act(() => add("thread-1", { messageId: "m1", path: "b.md", text: "late" }));
        await waitFor(() => expect(useDiffCommentStore.getState().drafts["thread-1"]?.map((comment) => comment.text)).toEqual(["late"]));
    });

    it("lets a comment be removed, and the draft be discarded", async () => {
        const user = userEvent.setup();

        mount(PATCH);
        await commentOnTwoLines("one");

        const draft = within(screen.getByRole("region", { name: "Comments for the agent" }));

        await user.click(draft.getByRole("button", { name: "Remove the comment on src/a.ts:4-5" }));
        expect(useDiffCommentStore.getState().drafts["thread-1"]).toBeUndefined();
    });

    it("offers only file-level comments when the diff was too large to keep", async () => {
        const user = userEvent.setup();

        mount({ tooLarge: true });

        expect(screen.queryByRole("button", { name: "Open diff" })).toBeNull();
        expect(screen.queryByRole("listbox")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Comment on src/a.ts" }));
        await user.type(await screen.findByLabelText("Comment on the whole file src/a.ts"), "Split it");
        await user.click(screen.getByRole("button", { name: "Add comment" }));

        expect(useDiffCommentStore.getState().drafts["thread-1"]).toEqual([{ id: expect.any(String), messageId: "m1", path: "src/a.ts", text: "Split it" }]);

        await user.click(screen.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(1));
        expect((harness.calls[0]?.[1] as { text: string }).text).toContain("Comment 1 on src/a.ts (the whole file):\nSplit it");
    });

    it("returns focus to the button that opened a file comment when the box closes", async () => {
        const user = userEvent.setup();

        mount({ tooLarge: true });

        const opener = screen.getByRole("button", { name: "Comment on src/a.ts" });

        await user.click(opener);
        await user.click(await screen.findByRole("button", { name: "Cancel" }));
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(opener);

        await user.click(opener);
        await user.type(await screen.findByLabelText("Comment on the whole file src/a.ts"), "Split it");
        await user.click(screen.getByRole("button", { name: "Add comment" }));
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(opener);
    });

    it("holds the send in an ended session", async () => {
        harness.data = { "acp.functions.getHostSession": { status: "ended" } };
        mount({ tooLarge: true });
        useDiffCommentStore.getState().add("thread-1", { messageId: "m1", path: "b.md", text: "x" });

        const send = (await screen.findByRole("button", { name: "Send to agent" })) as HTMLButtonElement;

        await waitFor(() => expect(send.disabled).toBe(true));
    });

    it("sends in a fork that ended before its agent opened, since a message opens a new session", async () => {
        harness.data = { "acp.functions.getHostSession": { canResumeFork: true, status: "ended" } };
        mount({ tooLarge: true });
        useDiffCommentStore.getState().add("thread-1", { messageId: "m1", path: "b.md", text: "x" });

        const send = (await screen.findByRole("button", { name: "Send to agent" })) as HTMLButtonElement;

        await waitFor(() => expect(send.disabled).toBe(false));
    });

    it("holds the send while a turn is running", async () => {
        harness.data["chat.streaming.getActiveStreamForThread"] = { _id: "s1" };
        mount({ tooLarge: true });
        useDiffCommentStore.getState().add("thread-1", { messageId: "m1", path: "b.md", text: "x" });

        const send = await screen.findByRole("button", { name: "Send to agent" });

        await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(true));
    });

    it("keeps the comment box open, says the draft is full and will not add a 31st comment", async () => {
        const user = userEvent.setup();

        mount({ tooLarge: true });

        const { add } = useDiffCommentStore.getState();

        act(() => {
            for (let index = 0; index < MAX_DRAFT_COMMENTS - 1; index += 1) {
                add("thread-1", { messageId: "m1", path: "b.md", text: `comment ${String(index)}` });
            }
        });

        await user.click(screen.getByRole("button", { name: "Comment on src/a.ts" }));

        const box = await screen.findByLabelText("Comment on the whole file src/a.ts");

        await user.type(box, "the last one");
        expect(screen.queryByRole("alert")?.textContent ?? "").not.toContain("full");
        await user.click(screen.getByRole("button", { name: "Add comment" }));
        expect(useDiffCommentStore.getState().drafts["thread-1"]).toHaveLength(MAX_DRAFT_COMMENTS);

        // The draft is full now: a 31st comment is neither stored nor lost from the box, which stays with its text.
        await user.click(screen.getByRole("button", { name: "Comment on src/a.ts" }));
        await user.type(await screen.findByLabelText("Comment on the whole file src/a.ts"), "one too many");

        const alert = screen.getAllByRole("alert").find((node) => node.textContent?.includes("full"));

        expect(alert?.textContent).toContain("full");
        expect((screen.getByRole("button", { name: "Add comment" }) as HTMLButtonElement).disabled).toBe(true);
        act(() => {
            screen.getByLabelText("Comment on the whole file src/a.ts").focus();
        });
        await user.keyboard("{Control>}{Enter}{/Control}");
        expect(useDiffCommentStore.getState().drafts["thread-1"]).toHaveLength(MAX_DRAFT_COMMENTS);
        expect((screen.getByLabelText("Comment on the whole file src/a.ts") as HTMLTextAreaElement).value).toBe("one too many");
    });

    describe("a comment that is not finished", () => {
        const TWO_FILES = [PATCH.trimEnd(), "--- a/b.md", "+++ b/b.md", "@@ -1,1 +1,2 @@", " title", "+text", ""].join("\n");
        const BOX_A = "Comment on src/a.ts, lines 4";
        const REASON = "Save or discard your earlier comment on this file before you start another.";
        const text = (name: string) => screen.getByRole<HTMLTextAreaElement>("textbox", { name }).value;

        it("stays when lines are commented in another file, and when the dialog is closed and opened", async () => {
            const user = userEvent.setup();

            mount(TWO_FILES);
            await user.click(screen.getByRole("button", { name: "Open diff" }));
            await user.click(await screen.findByRole("option", { name: NEW_LINE }));
            await user.keyboard("cWhy this?");
            await user.click(screen.getByRole("option", { name: B_TEXT }));
            await user.keyboard("{Enter}And this?");

            expect(text(BOX_A)).toBe("Why this?");
            expect(text("Comment on b.md, lines 2")).toBe("And this?");

            await user.click(screen.getByRole("button", { name: "Close" }));
            await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
            await user.click(screen.getByRole("button", { name: "Open diff" }));
            await screen.findByRole("textbox", { name: BOX_A });

            expect(text(BOX_A)).toBe("Why this?");

            await user.click(screen.getByRole("textbox", { name: BOX_A }));
            await user.keyboard("{Control>}{Enter}{/Control}");

            expect(useDiffCommentStore.getState().drafts["thread-1"]).toMatchObject([{ path: "src/a.ts", range: { from: 4, to: 4 }, text: "Why this?" }]);
        });

        it("is not moved to other lines of its file: the box takes the focus and says why, while an empty one moves", async () => {
            const user = userEvent.setup();

            mount(PATCH);
            await user.click(screen.getByRole("button", { name: "Open diff" }));
            await user.click(await screen.findByRole("option", { name: ANOTHER_LINE }));
            await user.keyboard("c");
            await user.click(screen.getByRole("option", { name: NEW_LINE }));
            await user.keyboard("cWhy this?");
            await user.click(screen.getByRole("option", { name: ANOTHER_LINE }));
            await user.keyboard("c");

            const box = screen.getByRole("textbox", { name: BOX_A });

            expect(text(BOX_A)).toBe("Why this?");
            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).toBe(box);
            expect(screen.getByText(REASON).id).toBe(box.getAttribute("aria-describedby"));

            await user.keyboard("!");

            expect(screen.queryByText(REASON)).toBeNull();
        });

        it("stays in the reply's own list of files when another file's box is opened or its button is pressed again", async () => {
            const user = userEvent.setup();

            mount({ tooLarge: true });
            await user.click(screen.getByRole("button", { name: "Comment on src/a.ts" }));
            await user.keyboard("Too big");
            await user.click(screen.getByRole("button", { name: "Comment on b.md" }));
            await user.click(screen.getByRole("button", { name: "Comment on src/a.ts" }));

            expect(text("Comment on the whole file src/a.ts")).toBe("Too big");
        });
    });

    describe("a diff with two hunks", () => {
        const open = async () => {
            mount(TWO_HUNKS);
            fireEvent.click(screen.getByRole("button", { name: "Open diff" }));
            await screen.findAllByRole("option");
        };

        const selected = (name: RegExp) => screen.getByRole("option", { name }).getAttribute("aria-selected") === "true";

        it("does not extend a selection from one hunk into the next with the keyboard", async () => {
            const user = userEvent.setup();

            await open();

            const two = screen.getByRole("option", { name: TWO });

            act(() => two.focus());
            act(() => {
                two.focus();
            });
            await user.keyboard(" ");
            act(() => {
                two.focus();
            });
            await user.keyboard("{Shift>}{ArrowDown}{/Shift}");

            expect(selected(TWO)).toBe(true);
            expect(selected(GONE)).toBe(false);

            act(() => {
                two.focus();
            });
            await user.keyboard("{Enter}");
            expect(await screen.findByLabelText("Comment on src/a.ts, lines 2")).toBeTruthy();
        });

        it("starts a new selection when shift-click lands in another hunk, and moves focus freely without shift", async () => {
            const user = userEvent.setup();

            await open();
            await user.click(screen.getByRole("option", { name: TWO }));
            fireEvent.click(screen.getByRole("option", { name: TWENTY }), { shiftKey: true });

            expect(selected(TWO)).toBe(false);
            expect(selected(GONE)).toBe(false);
            expect(selected(TWENTY)).toBe(true);

            const two = screen.getByRole("option", { name: TWO });

            act(() => two.focus());
            act(() => {
                two.focus();
            });
            await user.keyboard("{ArrowDown}");
            // eslint-disable-next-line testing-library/no-node-access -- focus is a property of the document, not of a queried node
            expect(document.activeElement).toBe(screen.getByRole("option", { name: GONE }));
        });

        it("still extends a selection within one hunk", async () => {
            const user = userEvent.setup();

            await open();

            const first = screen.getByRole("option", { name: ONE });

            act(() => first.focus());
            act(() => {
                first.focus();
            });
            await user.keyboard(" ");
            act(() => {
                first.focus();
            });
            await user.keyboard("{Shift>}{ArrowDown}{/Shift}");

            expect(selected(TWO)).toBe(true);
        });

        it("words a removed line in the person's language in the box label and the draft, not in English", async () => {
            const user = userEvent.setup();

            harness.translations = { removed: "entfernt" };
            await open();
            await user.click(screen.getByRole("option", { name: GONE }));
            act(() => {
                screen.getByRole("option", { name: GONE }).focus();
            });
            await user.keyboard("{Enter}");

            const box = await screen.findByLabelText("Comment on src/a.ts, lines 20 (entfernt)");

            await user.type(box, "why");
            await user.click(screen.getByRole("button", { name: "Add comment" }));

            expect(await screen.findByRole("button", { name: "Remove the comment on src/a.ts:20 (entfernt)" })).toBeTruthy();
            expect(screen.queryByText(REMOVED_WORD)).toBeNull();
        });
    });

    it("sends comments recreated after a failed send under a new request id, so they are not mistaken for its retry", async () => {
        const user = userEvent.setup();

        mount({ tooLarge: true });

        const { add, clear } = useDiffCommentStore.getState();

        act(() => add("thread-1", { messageId: "m1", path: "b.md", text: "same words" }));
        harness.sendResults = [{ error: "unreachable", ok: false }];
        await user.click(screen.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(1));
        await waitFor(() => expect((screen.getByRole("button", { name: "Send to agent" }) as HTMLButtonElement).disabled).toBe(false));

        // The person discards the comments and writes the same ones again: a new message.
        act(() => clear("thread-1"));
        act(() => add("thread-1", { messageId: "m1", path: "b.md", text: "same words" }));
        await user.click(screen.getByRole("button", { name: "Send to agent" }));
        await waitFor(() => expect(harness.calls).toHaveLength(2));

        const [first, second] = harness.calls.map(([, input]) => input as { requestId: string; text: string });

        expect(second?.text).toBe(first?.text);
        expect(second?.requestId).not.toBe(first?.requestId);
    });
});
