import { api } from "@neore/backend/api";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps, CSSProperties } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { ChatMessagesContext, ChatStreamingContext, ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import type { ChatMessagesContextValue, ChatStreamingContextValue, ThreadData } from "@/features/chat/core/context/chat-context-types";
import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import type { UIMessage } from "@/lib/agent";
import { ago, HOUR } from "@/storybook/clock";
import {
    ADDS_TESTS,
    HANDLES_REFUNDS,
    LONG_LINES,
    LONG_REVIEW,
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

const openDialog = async (): Promise<HTMLElement> => {
    await userEvent.click(await screen.findByRole("button", { name: "Open later changes" }));

    const dialog = await screen.findByRole("dialog", { name: "Changes since this review" });

    await transitionsEnded(dialog);

    return dialog;
};

/** Under a review sent to a coding agent: whether a later reply changed each commented file, and those replies' diffs. */
const meta = {
    args: { message: REVIEW as unknown as UIMessage },
    beforeEach: () => () => useDiffCommentStore.setState({ drafts: {}, editing: {}, focusDue: {} }),
    component: ReviewFollowUp,
    decorators: [inChat],
    parameters: { layout: "padded", msw: { handlers: handlers() } },
    title: "Chat/Host/Changes since a review",
} satisfies Meta<typeof ReviewFollowUp>;

export default meta;

type Story = StoryObj<typeof meta>;

const THREE_REPLIES = { chat: { replies: [ROUNDS_ONCE, ADDS_TESTS, HANDLES_REFUNDS] } satisfies ChatParameters };

/** One file changed, one deleted, and one no reply wrote to. */
export const MixedResults: Story = { parameters: { chat: { replies: [ROUNDS_ONCE] } satisfies ChatParameters } };

/** The agent works on the review: nothing is claimed about any file, and there is nothing to open. */
export const AgentStillWorking: Story = {
    parameters: { msw: { handlers: handlers({ streamId: STREAM_ID }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByText("No change reported yet")).toHaveLength(3);
        await expect(canvas.queryByRole("button", { name: "Open later changes" })).not.toBeInTheDocument();
    },
};

export const OneComment: Story = {
    args: { message: reviewMessage([{ path: "src/billing/invoice.ts", text: "Round once, at the end." }], 1) as unknown as UIMessage },
    parameters: { chat: { replies: [ROUNDS_ONCE] } satisfies ChatParameters },
};

/** Eight comments: deep paths, a comment of several lines, and one file commented twice. */
export const ManyComments: Story = {
    args: { message: LONG_REVIEW as unknown as UIMessage },
    parameters: { chat: { replies: [ROUNDS_ONCE, RESUMES_AT_CURSOR] } satisfies ChatParameters },
};

/** Someone the chat is shared with reads the same diffs and cannot comment on them. */
export const SharedReadOnly: Story = {
    parameters: { chat: { isShared: true, replies: [ROUNDS_ONCE, ADDS_TESTS] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await expect(dialog.getByRole("button", { name: "Reply 1 after the review" })).toHaveAttribute("aria-expanded", "true");
        await expect(dialog.queryByRole("button", { name: /^Comment/u })).not.toBeInTheDocument();
    },
};

/** The first reply's diff is open, the others show their files. Closing the dialog gives the focus back to its button. */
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

        await expect(dialog.getByRole("button", { name: "Reply 1 after the review" })).toHaveAttribute("aria-expanded", "true");
        await expect(dialog.getByRole("button", { name: "Reply 2 after the review" })).toHaveAttribute("aria-expanded", "false");
        await expect(dialog.getByRole("button", { name: "Reply 3 after the review" })).toHaveAttribute("aria-expanded", "false");
    },
};

/** A second reply opened, with a comment being written in it: closing the section and opening it again keeps the text. */
export const DialogSecondReplyOpened: Story = {
    parameters: THREE_REPLIES,
    play: async () => {
        const dialog = within(await openDialog());
        const second = dialog.getByRole("button", { name: "Reply 2 after the review" });

        await userEvent.click(second);

        const reply = within(dialog.getByRole("region", { name: "Reply 2 after the review" }));

        await userEvent.click(reply.getByRole("button", { name: "Comment on file src/billing/invoice.test.ts" }));
        await userEvent.type(reply.getByRole("textbox"), "Add a case with a refund.");
        await userEvent.click(second);
        await expect(reply.queryByRole("textbox")).not.toBeInTheDocument();
        await userEvent.click(second);
        await expect(reply.getByRole("textbox")).toHaveValue("Add a case with a refund.");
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
        await expect(dialog.queryByRole("button", { name: "Reply 2 after the review" })).not.toBeInTheDocument();
        await expect(dialog.getByText("The diff of this reply is not available. Its files and their line counts are shown.")).toBeInTheDocument();
    },
};

/** A comment on a later reply's line waits in the draft under the diffs, ready to go to the agent as the next review. */
export const DialogDraftedComment: Story = {
    parameters: { chat: { replies: [ROUNDS_ONCE] } satisfies ChatParameters },
    play: async () => {
        const dialog = within(await openDialog());

        await userEvent.click(dialog.getByRole("option", { name: /^Line 39, added:/u }));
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
