import { api } from "@neore/backend/api";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps, CSSProperties, FC } from "react";
import { useRef, useState } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { ChatMessagesContext, ChatStreamingContext, ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import type { ChatMessagesContextValue, ChatStreamingContextValue, ThreadData } from "@/features/chat/core/context/chat-context-types";
import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import { useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import { useDiffViewStore } from "@/features/develop/lib/diff-view-store";
import type { UIMessage } from "@/lib/agent";
import { ago, HOUR } from "@/storybook/clock";
import {
    ADDS_TESTS,
    agentReply,
    CHANGED_WORDS,
    EDITED_PASSAGES,
    HANDLES_REFUNDS,
    LARGE_CHANGE,
    LONG_LINES,
    LONG_REVIEW,
    MOVED_IN,
    NO_DIFF_KEPT,
    RESUMES_AT_CURSOR,
    REVIEW,
    reviewMessage,
    ROUNDS_ONCE,
} from "@/storybook/fixtures/agent-review";
import type { ChatMessage } from "@/storybook/fixtures/chat";
import { STREAM_ID, thread, THREAD_IDS } from "@/storybook/fixtures/chat";
import { ownedBy } from "@/storybook/fixtures/owner";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { exitAnimationEnded, transitionsEnded } from "@/storybook/play";

import { useComposerPrefill } from "./composer-prefill";
import ReviewFollowUp from "./review-follow-up";

type FollowUpProps = ComponentProps<typeof ReviewFollowUp>;

interface ChatParameters {
    /** Opened by someone the chat is shared with: their copy names another owner, and not that a computer runs it. */
    isShared?: boolean;
    /** What came after the review. */
    replies?: ReadonlyArray<ChatMessage>;
}

const OWN_THREAD = thread({ _id: THREAD_IDS.main, runner: "host" } as Parameters<typeof thread>[0]);
const SHARED_THREAD = thread({ _id: THREAD_IDS.main, userId: "user_grace" } as Parameters<typeof thread>[0]);

/** The chat the row reads: its thread, the review and what came after it, in a column as wide as the chat's. */
const inChat: Decorator<FollowUpProps> = (Story, { args, parameters }) => {
    const { isShared = false, replies = [] } = (parameters.chat ?? {}) as ChatParameters;

    return (
        <ChatThreadContext
            value={{
                isNewThread: false,
                model: "anthropic/claude-sonnet-4.5",
                thread: ownedBy(isShared ? SHARED_THREAD : OWN_THREAD) as unknown as ThreadData,
                threadId: THREAD_IDS.main,
            }}
        >
            <ChatMessagesContext value={{ messages: [args.message, ...(replies as unknown as UIMessage[])] } as ChatMessagesContextValue}>
                <ChatStreamingContext value={{ isStreaming: false } as ChatStreamingContextValue}>
                    <div className="prose dark:prose-invert w-full" style={{ "--thread-max-width": "48rem", maxWidth: "48rem" } as CSSProperties}>
                        <Story />
                    </div>
                </ChatStreamingContext>
            </ChatMessagesContext>
        </ChatThreadContext>
    );
};

/** One change of 80 lines. */
const LONG_TABLE = agentReply(
    "Every region has its own rate now.",
    1,
    [
        "--- /dev/null",
        "+++ b/src/billing/regions.ts",
        "@@ -0,0 +1,80 @@",
        ...Array.from({ length: 80 }, (_, row) => `+rates.set("region-${String(row)}", 0.19);`),
        "",
    ].join("\n"),
);

/** Stands for the message box of the chat: takes the lines a person asks about, as the coding agent's box does. */
const MessageBox: FC = () => {
    const [chips, setChips] = useState<{ label: string; text: string }[]>([]);
    const box = useRef<HTMLTextAreaElement>(null);

    useComposerPrefill(THREAD_IDS.main, (text, label = "") => {
        setChips((current) => [...current, { label, text }]);
        box.current?.focus();
    });

    return (
        <div className="mt-4 space-y-2 rounded-xl border p-3 text-sm">
            {chips.map(({ label, text }) => (
                <div key={label}>
                    <p className="font-medium">{label}</p>
                    <pre className="text-xs whitespace-pre-wrap">{text}</pre>
                </div>
            ))}
            <textarea aria-label="Message to the coding agent" className="w-full" defaultValue="Before you go on:" ref={box} />
        </div>
    );
};

const withMessageBox: Decorator<FollowUpProps> = (Story) => (
    <>
        <Story />
        <MessageBox />
    </>
);

const handlers = (activeStream: { streamId: typeof STREAM_ID } | null = null) => {
    return {
        lunora: lunoraHandlers(
            ...userFixtures(),
            lunora(api.acp.functions.getHostSession, {
                _id: "acp_session_1",
                agentKey: "claude-code",
                agentLabel: "Claude Code",
                createdAt: ago(HOUR),
                deviceId: "device_nova",
                folderId: "folder_billing",
                folderLabel: "~/Projects/billing",
                status: "idle",
                threadId: THREAD_IDS.main,
            }),
            lunora(api.chat.streaming.getActiveStreamForThread, activeStream),
        ),
    };
};

const reply = (number: number): RegExp => new RegExp(String.raw`^Reply ${String(number)}\b`, "u");

const openDialog = async (): Promise<HTMLElement> => {
    await userEvent.click(await screen.findByRole("button", { name: "Open later changes" }));

    const dialog = await screen.findByRole("dialog", { name: "Changes since this review" });

    await transitionsEnded(dialog);

    return dialog;
};

/** Under a review sent to a coding agent: whether a later reply changed each commented file, and those replies' diffs. */
const meta = {
    // No message stands above the card here, so there is no gap for it to take back.
    args: { isLast: true, message: REVIEW as unknown as UIMessage },
    beforeEach: () => () => {
        useDiffCommentStore.setState({ drafts: {}, editing: {}, focusDue: {} });
        useUnfinishedCommentsStore.setState({ boxes: {} });
    },
    component: ReviewFollowUp,
    decorators: [inChat],
    parameters: { layout: "padded", msw: { handlers: handlers() } },
    title: "Chat/Host/Changes since a review",
} satisfies Meta<typeof ReviewFollowUp>;

export default meta;

type Story = StoryObj<typeof meta>;

const THREE_REPLIES = { chat: { replies: [ROUNDS_ONCE, ADDS_TESTS, HANDLES_REFUNDS] } satisfies ChatParameters };

/** One file changed, one deleted, and one no reply wrote to, which stands out: it is the one to follow up. */
export const MixedResults: Story = { parameters: { chat: { replies: [ROUNDS_ONCE] } satisfies ChatParameters } };

/** The agent works on the review: nothing is claimed about any file, and there is nothing to open. */
export const AgentStillWorking: Story = {
    parameters: { msw: { handlers: handlers({ streamId: STREAM_ID }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByText("No change reported yet")).toHaveLength(3);
        await expect(canvas.getByText("0 of 3 commented files changed so far")).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Open later changes" })).not.toBeInTheDocument();
    },
};

export const OneComment: Story = {
    args: { message: reviewMessage([{ path: "src/billing/invoice.ts", text: "Round once, at the end." }], 1) as unknown as UIMessage },
    parameters: { chat: { replies: [ROUNDS_ONCE] } satisfies ChatParameters },
};

/** Eight comments on seven files: deep paths keep their file name and lines, one comment has several lines, and one file is commented twice. */
export const ManyComments: Story = {
    args: { message: LONG_REVIEW as unknown as UIMessage },
    parameters: { chat: { replies: [ROUNDS_ONCE, RESUMES_AT_CURSOR] } satisfies ChatParameters },
};

/** Someone the chat is shared with reads the same diffs and cannot comment on them. */
export const SharedReadOnly: Story = {
    parameters: { chat: { isShared: true, replies: [ROUNDS_ONCE, ADDS_TESTS] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await expect(dialog.getByRole("button", { name: reply(1) })).toHaveAttribute("aria-expanded", "true");
        await expect(dialog.queryByRole("button", { name: /^Comment/u })).not.toBeInTheDocument();

        // The keys go from the heading through both replies.
        dialog.getByRole("button", { name: reply(1) }).focus();
        await userEvent.keyboard("jjj");
        await expect(dialog.getByRole("button", { name: reply(2) })).toHaveAttribute("aria-expanded", "true");
        await expect(within(dialog.getByRole("region", { name: "Reply 2" })).getByRole("group", { name: /^Change:/u })).toHaveFocus();
    },
};

/** The first reply's diff is open, the others show their files, each beside what the reply said first. Closing the dialog gives the focus back to its button. */
export const DialogThreeReplies: Story = {
    parameters: THREE_REPLIES,
    play: async () => {
        const popup = await openDialog();

        await userEvent.keyboard("{Escape}");
        await exitAnimationEnded(popup);
        await waitFor(async () => {
            await expect(screen.getByRole("button", { name: "Open later changes" })).toHaveFocus();
        });

        const dialog = within(await openDialog());

        await expect(dialog.getByRole("button", { name: reply(1) })).toHaveAttribute("aria-expanded", "true");
        await expect(dialog.getByRole("button", { name: reply(2) })).toHaveAttribute("aria-expanded", "false");
        await expect(dialog.getByRole("button", { name: reply(3) })).toHaveAttribute("aria-expanded", "false");

        // By file from the first heading: two files in the first reply, then the second reply opens, and the third stays closed.
        dialog.getByRole("button", { name: reply(1) }).focus();
        await userEvent.keyboard("nnn");
        await expect(dialog.getByRole("region", { name: "Changes to src/billing/invoice.test.ts" })).toHaveFocus();
        await expect(dialog.getByRole("button", { name: reply(3) })).toHaveAttribute("aria-expanded", "false");
    },
};

/** A second reply opened, with a comment being written in it: closing the section or the dialog and opening it again keeps the text. */
export const DialogSecondReplyOpened: Story = {
    parameters: THREE_REPLIES,
    play: async () => {
        const popup = await openDialog();
        const dialog = within(popup);
        const toggle = dialog.getByRole("button", { name: reply(2) });

        await userEvent.click(toggle);

        const second = within(dialog.getByRole("region", { name: "Reply 2" }));

        await userEvent.click(second.getByRole("button", { name: "Comment on file src/billing/invoice.test.ts" }));
        await userEvent.type(second.getByRole("textbox"), "Add a case with a refund.");
        await userEvent.click(toggle);
        await expect(second.queryByRole("textbox")).not.toBeInTheDocument();
        await userEvent.click(toggle);
        await expect(second.getByRole("textbox")).toHaveValue("Add a case with a refund.");

        // Closing the whole dialog keeps it as well, beside a comment started in another reply.
        await userEvent.click(await dialog.findByRole("option", { name: /^Line 39, added:/u }));
        await userEvent.keyboard("{Enter}Use the helper.");
        await userEvent.click(dialog.getByRole("button", { name: "Close" }));
        await exitAnimationEnded(popup);

        const again = within(await openDialog());

        await userEvent.click(again.getByRole("button", { name: reply(2) }));
        await expect(again.getByRole("textbox", { name: "Comment on src/billing/invoice.ts, lines 39" })).toHaveValue("Use the helper.");
        await expect(again.getByRole("textbox", { name: "Comment on the whole file src/billing/invoice.test.ts" })).toHaveValue("Add a case with a refund.");
    },
};

/** A comment opened at its change: the latest reply that wrote the file is open, with the focus on that file, and closing goes back to the row. */
export const DialogFromAComment: Story = {
    parameters: THREE_REPLIES,
    play: async ({ canvas }) => {
        // A file no reply wrote is plain text.
        await expect(canvas.queryByRole("button", { name: /docs\/billing\.md/u })).not.toBeInTheDocument();

        const row = await canvas.findByRole("button", { name: "Open the change to src/billing/invoice.ts:39-41" });

        await userEvent.click(row);

        const popup = await screen.findByRole("dialog", { name: "Changes since this review" });

        await userEvent.keyboard("{Escape}");
        await exitAnimationEnded(popup);
        await waitFor(async () => {
            await expect(row).toHaveFocus();
        });
        await userEvent.keyboard("{Enter}");

        const dialog = within(await screen.findByRole("dialog", { name: "Changes since this review" }));

        await waitFor(async () => {
            await expect(dialog.getByRole("region", { name: "Changes to src/billing/invoice.ts" })).toHaveFocus();
        });
        await expect(dialog.getByRole("button", { name: reply(1) })).toHaveAttribute("aria-expanded", "false");
        await expect(dialog.getByRole("button", { name: reply(3) })).toHaveAttribute("aria-expanded", "true");

        // On a phone too, what the header says of the file leaves its path whole.
        const path = dialog.getByRole("heading", { name: "src/billing/invoice.ts" });

        await expect(path.scrollWidth).toBeLessThanOrEqual(path.clientWidth);
    },
};

/** Lines wider than the dialog scroll inside their file, and a reply that kept no diff says so. */
export const DialogLongLinesAndMissingDiff: Story = {
    parameters: { chat: { replies: [LONG_LINES, NO_DIFF_KEPT] } satisfies ChatParameters },
    play: async () => {
        const popup = await openDialog();
        const dialog = within(popup);
        const lines = dialog.getByRole("listbox", { name: "Lines of src/billing/invoice.ts" });

        await expect(lines.scrollWidth).toBeGreaterThan(lines.clientWidth);
        await expect(popup.scrollWidth).toBeLessThanOrEqual(popup.clientWidth);

        // The bar of a selected line stays at the edge when its line is scrolled, and the text does not move for it.
        const line = dialog.getByRole("option", { name: /^Line 62, added:/u });
        const text = () => within(line).getByText("BillingError").getBoundingClientRect().left;
        const before = text();

        await userEvent.click(line);
        await expect(text()).toBeCloseTo(before, 0);
        lines.scrollLeft = getComputedStyle(lines).direction === "rtl" ? -300 : 300;
        await waitFor(async () => {
            await expect(text()).not.toBeCloseTo(before, 0);
        });

        const bar = line.querySelector("[aria-hidden]")?.getBoundingClientRect();
        const box = lines.getBoundingClientRect();

        await expect(getComputedStyle(lines).direction === "rtl" ? box.right - (bar?.right ?? 0) : (bar?.left ?? 0) - box.left).toBeCloseTo(0, 0);
        await expect(dialog.queryByRole("button", { name: reply(2) })).not.toBeInTheDocument();
        await expect(dialog.getByText("The diff of this reply is not available. Its files and their line counts are shown.")).toBeInTheDocument();
    },
};

/**
 * The old file beside the new one. A long line wraps and its row stays in line. A selection on the new side takes the removed line in between
 * with it, as the comment quotes it. A phone has no room for two sides and does not offer the choice.
 */
export const DialogSideBySide: Story = {
    beforeEach: () => () => {
        useDiffViewStore.setState({ sideBySide: false });
    },
    parameters: { chat: { replies: [LONG_LINES] } satisfies ChatParameters },
    play: async () => {
        const popup = await openDialog();
        const dialog = within(popup);
        const isWide = globalThis.matchMedia("(min-width: 768px)").matches;

        if (!isWide) {
            await expect(dialog.queryByRole("button", { name: "Side by side, where there is room" })).not.toBeInTheDocument();

            return;
        }

        await userEvent.click(dialog.getByRole("button", { name: "Side by side, where there is room" }));

        const lines = dialog.getByRole("listbox", { name: "Lines of src/billing/invoice.ts" });
        const removed = dialog.getByRole("option", { name: /^Line 62, removed:/u });
        const added = dialog.getByRole("option", { name: /^Line 62, added:/u });

        await expect(lines.scrollWidth).toBe(lines.clientWidth);
        await expect(removed.getBoundingClientRect().top).toBe(added.getBoundingClientRect().top);
        await expect(removed.getBoundingClientRect().height).toBe(added.getBoundingClientRect().height);

        await userEvent.click(dialog.getByRole("option", { name: /^Line 61, unchanged:/u }));
        await userEvent.keyboard("{Shift>}{ArrowDown}{/Shift}");
        await expect(added).toHaveFocus();
        await expect(removed).toHaveAttribute("aria-selected", "true");
        await userEvent.click(dialog.getByRole("button", { name: "Comment on lines 61-62" }));
        await userEvent.keyboard("Say which currencies.");
        await userEvent.click(dialog.getByRole("button", { name: "Add comment" }));

        // Both lines are marked, the mark in place of the line between the two sides.
        const mark = getComputedStyle(removed);

        await expect(mark.borderLeftWidth).toBe("2px");
        await expect(getComputedStyle(added).borderLeft).toBe(mark.borderLeft);
    },
};

/** Two passages of one file, both counting from line 1: a selection stays in its own passage. */
export const DialogEditedPassages: Story = {
    parameters: { chat: { replies: [EDITED_PASSAGES] } satisfies ChatParameters },
    play: async () => {
        const popup = await openDialog();
        const dialog = within(popup);
        const [first, second] = dialog.getAllByRole("option", { name: /^Line 1, removed:/u });

        await userEvent.click(first as HTMLElement);
        await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowDown}{/Shift}");

        await expect(first).toHaveAttribute("aria-selected", "true");
        await expect(second).toHaveAttribute("aria-selected", "false");
        await expect(dialog.getByText(/excerpt 2: line numbers are not the file's/u)).toBeVisible();
    },
};

/**
 * In a line that was changed the changed words stand out, on both of its sides. Two lines that only stand beside each other get no marks, an emoji is
 * marked whole, and a line's name stays the line. The marks stay in view on a selected line.
 */
export const DialogChangedWords: Story = {
    beforeEach: () => () => {
        useDiffViewStore.setState({ sideBySide: false });
    },
    parameters: { chat: { replies: [CHANGED_WORDS] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());
        const marksOf = (name: RegExp) => [...dialog.getByRole("option", { name }).querySelectorAll(".diff-word")].map((mark) => mark.textContent);
        const check = async () => {
            await expect(marksOf(/^Line 22, removed:/u)).toEqual(["amount", "net"]);
            await expect(marksOf(/^Line 22, added:/u)).toEqual(["cents", "gross"]);
            await expect(marksOf(/^Line 23, removed:/u)).toEqual([]);
            await expect(marksOf(/^Line 23, added:/u)).toEqual([]);
            await expect(marksOf(/^Line 24, removed:/u)).toEqual(["amount", '"EUR"', "👍🏽"]);
            await expect(marksOf(/^Line 24, added:/u)).toEqual(["cents", "invoice.currency, { label }", "👍🏿"]);
        };

        await check();
        await userEvent.click(dialog.getByRole("option", { name: /^Line 22, added: \+ const cents = Math\.round\(invoice\.gross \* 100\) \/ 100;$/u }));

        const selected = dialog.getByRole("option", { name: /^Line 22, added:/u });

        await expect(selected).toHaveAttribute("aria-selected", "true");
        await expect(getComputedStyle(selected.querySelector(".diff-word") as Element).textDecorationLine).toBe("underline");

        const toggle = dialog.queryByRole("button", { name: "Side by side, where there is room" });

        // A phone has one column.
        if (toggle !== null) {
            await userEvent.click(toggle);
            await check();
        }
    },
};

/** Lines that were only moved in are drawn unchanged, a hunk with nothing else is one line of the list, and Enter shows it. */
export const DialogWhitespaceHidden: Story = {
    beforeEach: () => () => {
        useDiffViewStore.setState({ hideWhitespace: false });
    },
    parameters: { chat: { replies: [MOVED_IN] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await userEvent.click(dialog.getByRole("button", { name: "Hide whitespace changes" }));
        await expect(await dialog.findByText("2 whitespace changes are hidden.")).toBeVisible();
        await expect(dialog.getByRole("option", { name: /^Line 23, unchanged: const amount/u })).toBeVisible();

        const folded = dialog.getByRole("option", { name: /^Only whitespace has changed in lines \d+ to \d+\./u });

        folded.focus();
        await userEvent.keyboard("{Enter}");
        await expect(dialog.getByRole("option", { name: /, unchanged: const rounded/u })).toHaveFocus();
        await expect(await dialog.findByText("1 whitespace change is hidden.")).toBeVisible();
    },
};

/** A match in a reply that was never opened: the line says which reply it is in, and going there opens it. Escape closes the search, not the dialog. */
export const DialogSearch: Story = {
    parameters: { chat: { replies: [ROUNDS_ONCE, ADDS_TESTS, NO_DIFF_KEPT] } satisfies ChatParameters },
    play: async () => {
        const element = await openDialog();
        const dialog = within(element);
        const second = dialog.getByRole("button", { name: reply(2) });

        await expect(second).toHaveAttribute("aria-expanded", "false");
        await userEvent.click(dialog.getByRole("button", { name: "Search in the diffs" }));
        await userEvent.type(dialog.getByRole("textbox", { name: "Search in the diffs" }), "expect(");
        await expect(await dialog.findByText("1 match in 1 file")).toBeVisible();
        await expect(dialog.getByText(/The diff of 1 reply is not available, so it is not searched\./u)).toBeVisible();
        await userEvent.keyboard("{Enter}");
        await expect(second).toHaveAttribute("aria-expanded", "true");
        await expect(dialog.getByText(/^Reply 2: src\/billing\/invoice\.test\.ts, line 8/u)).toBeVisible();
        await waitFor(() => expect(CSS.highlights.get("diff-find-current")?.size).toBe(1));

        const bar = dialog.getByRole("search");

        // The bar stays on top, and the keys of the review stop below it.
        dialog.getByRole("option", { name: /^Line 8, added: \+ expect/u }).focus();
        await userEvent.keyboard("pn");
        await expect(document.activeElement?.getBoundingClientRect().top).toBeGreaterThanOrEqual(bar.getBoundingClientRect().bottom);
        await userEvent.click(dialog.getByRole("textbox", { name: "Search in the diffs" }));
        await userEvent.keyboard("{Escape}");
        await expect(dialog.queryByRole("search")).toBeNull();
        await expect(dialog.getByRole("option", { name: /^Line 8, added: \+ expect/u })).toHaveFocus();
        await expect(element).toBeVisible();
        await userEvent.click(dialog.getByRole("button", { name: "Search in the diffs" }));
        await userEvent.type(dialog.getByRole("textbox", { name: "Search in the diffs" }), "invoiceTotal");
        // From a line as well, the search is the first to close.
        dialog.getByRole("option", { name: /^Line 8, added: \+ expect/u }).focus();
        await userEvent.keyboard("{Escape}");
        await expect(dialog.queryByRole("search")).toBeNull();
        await expect(element).toBeVisible();
        await userEvent.click(dialog.getByRole("button", { name: "Search in the diffs" }));
        await userEvent.type(dialog.getByRole("textbox", { name: "Search in the diffs" }), "invoiceTotal");
        await userEvent.keyboard("{Enter}");
    },
};

/** The same where the diffs are only read. */
export const DialogSearchReadOnly: Story = {
    parameters: { chat: { isShared: true, replies: [ROUNDS_ONCE, ADDS_TESTS] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await userEvent.click(dialog.getByRole("button", { name: "Search in the diffs" }));
        await userEvent.type(dialog.getByRole("textbox", { name: "Search in the diffs" }), "invoiceTotal(lines)");
        await userEvent.keyboard("{Enter}");
        await expect(await dialog.findByText(/^Reply 2: src\/billing\/invoice\.test\.ts, line 8/u)).toBeVisible();
        await waitFor(() => expect(CSS.highlights.get("diff-find-current")?.size).toBe(1));
    },
};

/** A large diff draws only the lines near the view, is as wide as its longest line from the start, and the keys reach the rest. */
export const DialogLargeDiff: Story = {
    parameters: { chat: { replies: [LARGE_CHANGE] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());
        const lines = dialog.getByRole("listbox", { name: "Lines of src/billing/rates.ts" });
        const options = [...lines.querySelectorAll<HTMLElement>("[role=option]")];
        const [first] = options;
        const last = options.at(-1);
        const width = lines.scrollWidth;

        await expect(options).toHaveLength(600);
        await expect(width).toBeGreaterThan(lines.clientWidth);
        await expect(last?.checkVisibility({ contentVisibilityAuto: true })).toBe(false);

        first?.focus();
        await userEvent.keyboard("{End}");
        await expect(last).toHaveFocus();
        await waitFor(async () => {
            await expect(last?.checkVisibility({ contentVisibilityAuto: true })).toBe(true);
        });
        await expect(lines.scrollWidth).toBe(width);
    },
};

/** Selected lines go beside what is typed in the message box: the dialog closes, and the box has the focus. */
export const DialogAskAboutLines: Story = {
    decorators: [withMessageBox],
    parameters: { chat: { replies: [ROUNDS_ONCE] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await userEvent.click(dialog.getByRole("option", { name: /^Line 39, added:/u }));
        await userEvent.click(dialog.getByRole("button", { name: "Ask about lines 39" }));
        await expect(await screen.findByText("src/billing/invoice.ts:39")).toBeVisible();

        const box = screen.getByRole("textbox", { name: "Message to the coding agent" });

        await expect(screen.queryByRole("dialog")).toBeNull();
        await expect(box).toHaveFocus();
        await expect(box).toHaveValue("Before you go on:");
    },
};

/** More lines than one question takes are refused whole, and the button says so before it is pressed. */
export const DialogAskTooManyLines: Story = {
    decorators: [withMessageBox],
    parameters: { chat: { replies: [LONG_TABLE] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await userEvent.click(dialog.getByRole("option", { name: /^Line 1, added:/u }));
        await expect(dialog.getByRole("button", { name: "Ask about lines 1" })).toHaveAttribute("aria-disabled", "false");
        await userEvent.keyboard("{Shift>}{End}{/Shift}");

        const ask = dialog.getByRole("button", { name: "Ask about lines 1-80" });

        await expect(ask).toHaveAttribute("aria-disabled", "true");
        await expect(ask).toHaveAccessibleDescription("Quote up to 60 lines or 8 KiB at a time. Select less and try again.");
        ask.scrollIntoView({ block: "end" });
    },
};

/** A comment on a later reply's line waits in the draft under the diffs, ready to go to the agent as the next review. */
export const DialogDraftedComment: Story = {
    parameters: { chat: { replies: [ROUNDS_ONCE] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await userEvent.click(await dialog.findByRole("option", { name: /^Line 39, added:/u }));
        await userEvent.click(dialog.getByRole("button", { name: "Comment on lines 39" }));
        await userEvent.type(dialog.getByRole("textbox"), "Good. Use the same helper for tax.");
        await userEvent.click(dialog.getByRole("button", { name: "Add comment" }));

        const send = await dialog.findByRole("button", { name: "Send to agent" });

        await waitFor(async () => {
            await expect(send).toBeEnabled();
        });
        send.scrollIntoView({ block: "end" });
        await expect(useDiffCommentStore.getState().drafts[THREAD_IDS.main]).toMatchObject([{ messageId: ROUNDS_ONCE.id }]);
    },
};
