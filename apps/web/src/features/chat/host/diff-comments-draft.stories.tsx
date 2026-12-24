import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent } from "storybook/test";

import { ago, MINUTE } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

import DiffCommentsDraft from "./diff-comments-draft";
import { useDiffCommentStore } from "./diff-comments-store";

const THREAD_ID = "thread_review";

const COMMENTS = [
    {
        messageId: "reply_1",
        path: "src/billing/invoice.ts",
        range: { from: 42, hunk: "@@ -40,6 +40,8 @@", lineIds: [], quoted: ["+    const total = sum(lines);"], side: "new" as const, to: 42 },
        text: "This rounds twice. Round once, at the end.",
    },
    { messageId: "reply_1", path: "docs/billing.md", text: "Say which currencies are supported." },
];

/** Above a coding agent's composer: the comments written on the diff, sent together as one message. */
const meta = {
    args: { threadId: THREAD_ID },
    beforeEach: () => () => useDiffCommentStore.setState({ drafts: {}, editing: {}, focusDue: {} }),
    component: DiffCommentsDraft,
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.acp.functions.getHostSession, {
                        _id: "acp_session_1",
                        agentKey: "claude-code",
                        agentLabel: "Claude Code",
                        createdAt: ago(60 * MINUTE),
                        deviceId: "device_nova",
                        folderLabel: "~/Projects/launch",
                        status: "idle",
                        threadId: THREAD_ID,
                    } as never),
                    lunora(api.chat.streaming.getActiveStreamForThread, null as never),
                ),
            },
        },
    },
    title: "Chat/Host/Review comments",
} satisfies Meta<typeof DiffCommentsDraft>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Written on the diff just now: a new message. */
export const Drafted: Story = {
    play: async ({ canvas }) => {
        for (const comment of COMMENTS) {
            useDiffCommentStore.getState().add(THREAD_ID, comment);
        }

        await expect(await canvas.findByRole("button", { name: "Send to agent" })).toBeEnabled();
        await expect(canvas.queryByRole("button", { name: "Send as a new message" })).not.toBeInTheDocument();
    },
};

/** Opened again from a review sent earlier: it says what sending does, and can be turned into a new message. */
export const FromAnEarlierReview: Story = {
    play: async ({ canvas }) => {
        useDiffCommentStore.getState().reopen(THREAD_ID, "review_1", COMMENTS);

        const asNew = await canvas.findByRole("button", { name: "Send as a new message" });

        await expect(canvas.getByText(/take the place of your earlier review/u)).toBeVisible();
        await userEvent.click(asNew);
        await expect(canvas.queryByText(/take the place of your earlier review/u)).not.toBeInTheDocument();
        await expect(canvas.getByText("2 comments ready to send to the agent")).toBeVisible();
        // Back to the state the story shows.
        useDiffCommentStore.getState().reopen(THREAD_ID, "review_1", []);
    },
};
