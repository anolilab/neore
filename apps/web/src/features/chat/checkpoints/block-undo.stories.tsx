import { blockId, diffBlocks } from "@neore/ai/utils/diff-blocks";
import { api } from "@neore/backend/api";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps, CSSProperties } from "react";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { ChatMessagesContext, ChatStreamingContext, ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import type { ChatMessagesContextValue, ChatStreamingContextValue, ThreadData } from "@/features/chat/core/context/chat-context-types";
import HostChanges from "@/features/chat/thread/host-changes";
import type { UIMessage } from "@/lib/agent";
import { assistantMessage, thread, THREAD_IDS, userMessage } from "@/storybook/fixtures/chat";
import { ownedBy } from "@/storybook/fixtures/owner";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

const FILE = "src/billing/invoice.ts";
const NEW_FILE = "src/billing/limits.ts";
/** Shown from what the agent reported, not from the recorded states: not marked `recorded`. */
const REPORTED_FILE = "src/billing/tax.ts";
const PATCH = [
    `--- a/${FILE}`,
    `+++ b/${FILE}`,
    "@@ -1,3 +1,3 @@",
    " import { round } from './money';",
    "-const maxLines = 100;",
    "+const maxLines = 200;",
    " ",
    "@@ -40,3 +40,3 @@",
    " export const refunds = () => {",
    "-    return 5;",
    "+    return 10;",
    " };",
    "--- /dev/null",
    `+++ b/${NEW_FILE}`,
    "@@ -0,0 +1,1 @@",
    "+export const limit = 1;",
    `--- a/${REPORTED_FILE}`,
    `+++ b/${REPORTED_FILE}`,
    "@@ -1,1 +1,1 @@",
    "-export const rate = 7;",
    "+export const rate = 19;",
    "",
].join("\n");

const PROMPT = userMessage("Raise both limits.", 1) as unknown as UIMessage;
const REPLY = assistantMessage("Raised both limits.", 1) as unknown as UIMessage;
const HOST_THREAD = thread({ _id: THREAD_IDS.main, runner: "host" } as Parameters<typeof thread>[0]);

/** What the page asked the computer to do, in order. */
const asked: unknown[] = [];

/** The second block is undone already; a call ends with `phrase`. */
const fixtures = (phrase: "folder_changed" | "restored"): LunoraFixture[] => [
    ...userFixtures(),
    lunora(api.acp.functions.getThreadCapabilities, {
        groups: { checkpoints: { fileRollback: { degradation: "none", supported: true } } },
        reportedAt: 1,
        version: 1,
    } as never),
    lunora(api.acp.checkpoints.listHostCheckpoints, (async () => {
        const second = diffBlocks(PATCH)[1];

        return {
            capable: true,
            checkpoints: [
                {
                    after: { status: "recorded" },
                    before: { status: "recorded" },
                    blocks: { undone: second ? [await blockId(second)] : [] },
                    canEdit: false,
                    capturedAt: 1,
                    messageId: PROMPT.id,
                    restorable: true,
                    state: "ready",
                    turnId: "turn-1",
                },
            ],
        };
    }) as never),
    lunora(api.acp.checkpoints.undoHostBlock, ((args: unknown) => {
        asked.push(args);

        return { callId: "call_block", sent: true };
    }) as never),
    lunora(
        api.acp.checkpoints.getRestorePlan,
        (phrase === "restored" ? { counts: { restored: 1, skipped: 0 }, phrase, state: "done" } : { phrase, state: "failed" }) as never,
    ),
];

type Props = ComponentProps<typeof HostChanges>;

const inChat: Decorator<Props> = (Story) => (
    <ChatThreadContext
        value={{
            isNewThread: false,
            model: "anthropic/claude-sonnet-4.5",
            thread: ownedBy(HOST_THREAD) as unknown as ThreadData,
            threadId: THREAD_IDS.main,
        }}
    >
        <ChatMessagesContext value={{ messages: [PROMPT, REPLY] } as ChatMessagesContextValue}>
            <ChatStreamingContext value={{ isStreaming: false } as ChatStreamingContextValue}>
                <div className="w-full" style={{ "--thread-max-width": "48rem", maxWidth: "48rem" } as CSSProperties}>
                    <Story />
                </div>
            </ChatStreamingContext>
        </ChatMessagesContext>
    </ChatThreadContext>
);

const meta = {
    args: {
        changes: {
            files: [
                { added: 2, path: FILE, recorded: true, removed: 2 },
                { added: 1, path: NEW_FILE, recorded: true, removed: 0 },
                { added: 1, path: REPORTED_FILE, removed: 1 },
            ],
            patch: PATCH,
        },
        messageId: REPLY.id,
        replyId: REPLY.id,
        threadId: THREAD_IDS.main,
    },
    beforeEach: () => {
        asked.length = 0;
    },
    component: HostChanges,
    decorators: [inChat],
    parameters: { layout: "padded", msw: { handlers: { lunora: lunoraHandlers(...fixtures("folder_changed")) } } },
    title: "Chat/Host/Undo one change",
} satisfies Meta<typeof HostChanges>;

export default meta;

type Story = StoryObj<typeof meta>;

const openDiff = async () => {
    await userEvent.click(await screen.findByRole("button", { name: "Open diff" }));

    return within(await screen.findByRole("dialog", { name: "Changes in this turn" }));
};

/** Each block of a recorded file has its control, a new or unrecorded file's none; an undone one can be put back. A changed file is said so. */
export const FileChangedSince: Story = {
    play: async () => {
        const dialog = await openDiff();
        const list = within(await dialog.findByRole("list", { name: `Changes of ${FILE} to undo` }));

        await expect(list.getAllByRole("listitem")).toHaveLength(2);
        await expect(dialog.queryByRole("list", { name: `Changes of ${NEW_FILE} to undo` })).not.toBeInTheDocument();
        await expect(dialog.queryByRole("list", { name: `Changes of ${REPORTED_FILE} to undo` })).not.toBeInTheDocument();
        await expect(await list.findByRole("button", { name: `Put back the change at Lines 40 to 42 of ${FILE}` })).toBeVisible();

        await userEvent.click(list.getByRole("button", { name: `Undo the change at Lines 1 to 3 of ${FILE}` }));

        await expect(await list.findByText("The file changed since this turn, so nothing was done.")).toBeVisible();
        await waitFor(() => expect(asked).toHaveLength(1));
        await expect(asked[0]).toMatchObject({ messageId: PROMPT.id, redo: false, threadId: THREAD_IDS.main });
    },
};

/** Putting an undone block back asks for a redo of that block alone, and says nothing once it is done. */
export const PutBack: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...fixtures("restored")) } } },
    play: async () => {
        const dialog = await openDiff();
        const list = within(await dialog.findByRole("list", { name: `Changes of ${FILE} to undo` }));

        await userEvent.click(await list.findByRole("button", { name: `Put back the change at Lines 40 to 42 of ${FILE}` }));

        await waitFor(() => expect(asked).toHaveLength(1));
        await expect(asked[0]).toMatchObject({ redo: true });
        await waitFor(() => expect(list.queryByText("Putting the change back…")).not.toBeInTheDocument());
        await expect(list.queryByText(/nothing was done/u)).not.toBeInTheDocument();
    },
};
