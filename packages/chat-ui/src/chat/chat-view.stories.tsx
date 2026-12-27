import type { GatewayModel } from "@neore/ai/models";
import { FileTextIcon, XIcon } from "@phosphor-icons/react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent } from "storybook/test";

import type { ChatMessage } from "../types/message";
import type { Thread } from "../types/thread";
import ChatView from "./chat-view";

const model = (fixture: Partial<GatewayModel> & Pick<GatewayModel, "id" | "mode" | "name" | "provider">): GatewayModel => {
    return { enabled: true, modelApiId: fixture.id, regions: ["US"], supportsFileInput: false, supportsMultimodal: false, supportsTools: true, ...fixture };
};

const CLAUDE = model({ displayProvider: "Anthropic", id: "anthropic/claude-sonnet-4.5", mode: "text", name: "Claude Sonnet 4.5", provider: "openrouter" });
const GPT = model({ displayProvider: "OpenAI", id: "openai/gpt-5", mode: "text", name: "GPT-5", provider: "openrouter" });

const THREAD: Thread = { _creationTime: Date.UTC(2026, 10, 5, 9), _id: "thread-1", title: "Retry policy questions" };

const MESSAGES: ChatMessage[] = [
    { id: "m1", parts: [{ text: "What does the retry policy do?", type: "text" }], role: "user" },
    {
        id: "m2",
        model: CLAUDE.id,
        parts: [{ text: "It retries a failed request up to three times, waiting longer after each failure.", type: "text" }],
        role: "assistant",
        status: "success",
    },
];

const meta: Meta<typeof ChatView> = {
    args: {
        availableModels: [CLAUDE, GPT],
        isStreaming: false,
        messages: MESSAGES,
        onSelectModel: fn(),
        onSendMessage: fn(),
        selectedModelId: CLAUDE.id,
        thread: THREAD,
    },
    component: ChatView,
    decorators: [
        (Story, { parameters }) => {
            if (parameters.phone) {
                // The side panel's own size: 360 by 640.
                return (
                    <div className="h-[640px] w-[360px] overflow-hidden border">
                        <Story />
                    </div>
                );
            }

            return (
                <div className="h-[36rem] max-w-3xl overflow-hidden rounded-lg border">
                    <Story />
                </div>
            );
        },
    ],
    title: "Chat/ChatView",
};

export default meta;

type Story = StoryObj<typeof meta>;

export const Conversation: Story = {
    play: async ({ args, canvas }) => {
        await expect(await canvas.findByRole("heading", { name: "Retry policy questions" })).toBeVisible();
        await userEvent.type(canvas.getByRole("textbox", { name: "Message input" }), "Thanks!{Enter}");
        await expect(args.onSendMessage).toHaveBeenCalledWith("Thanks!");
    },
};

export const NewThread: Story = {
    args: { messages: [], thread: { ...THREAD, title: undefined } },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("heading", { name: "New chat" })).toBeVisible();
        await expect(canvas.getByText("Start a conversation")).toBeVisible();
    },
};

export const WithBackButton: Story = {
    args: { onBack: fn() },
    play: async ({ args, canvas }) => {
        await userEvent.click(canvas.getByRole("button", { name: "Go back" }));
        await expect(args.onBack).toHaveBeenCalledOnce();
    },
};

export const Streaming: Story = {
    args: {
        isStreaming: true,
        messages: [...MESSAGES, { id: "m3", parts: [], role: "assistant", status: "pending" }],
        onStop: fn(),
    },
    play: async ({ args, canvas }) => {
        await expect(canvas.getByRole("button", { name: "Send message" })).toBeDisabled();
        // The field stays usable for writing while a reply runs.
        await expect(canvas.getByRole("textbox", { name: "Message input" })).toBeEnabled();
        await userEvent.click(canvas.getByRole("button", { name: "Stop" }));
        await expect(args.onStop).toHaveBeenCalledOnce();
    },
};

export const WithCardSlotAndHeaderActions: Story = {
    args: {
        composerCardSlot: <p className="text-muted-foreground px-3 pt-2 text-xs">notes.pdf attached</p>,
        headerActions: (
            <button className="rounded-md border px-2 py-1 text-xs" type="button">
                Share
            </button>
        ),
    },
    play: async ({ canvas }) => {
        await expect(canvas.getByText("notes.pdf attached")).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Share" })).toBeVisible();
    },
};

export const WithNewChatButton: Story = {
    args: { onBack: fn(), onNewChat: fn() },
    play: async ({ args, canvas }) => {
        await userEvent.click(canvas.getByRole("button", { name: "New chat" }));
        await expect(args.onNewChat).toHaveBeenCalledOnce();
    },
};

/** The model's name shows under its reply, not the id. */
export const ModelNameUnderReply: Story = {
    play: async ({ canvas }) => {
        await expect(canvas.getAllByText("Claude Sonnet 4.5").length).toBeGreaterThan(0);
        await expect(canvas.queryByText(CLAUDE.id)).toBeNull();
    },
};

const START_HEADER = (
    <header className="flex shrink-0 items-center gap-1 px-3 py-2.5">
        <span className="text-sm font-semibold">Neore</span>
    </header>
);

const PAGE_CARD = (
    <div className="p-2 pb-0">
        <div className="border-border flex items-center gap-2.5 rounded-xl border px-3 py-2">
            <FileTextIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
            <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold">Retry policies in distributed systems</p>
                <p className="text-muted-foreground truncate text-xs">example.com · whole page</p>
            </div>
            <button aria-label="Remove page" className="text-muted-foreground flex size-8 items-center justify-center rounded-full" type="button">
                <XIcon aria-hidden="true" className="size-4" />
            </button>
        </div>
    </div>
);

const QUICK_ACTIONS = (
    <div className="flex h-full flex-col justify-end gap-3 px-4 pb-4">
        <h2 className="text-2xl leading-tight font-medium tracking-tight text-balance">What about this page?</h2>
        <ul aria-label="Quick actions" className="flex flex-wrap gap-2">
            {["Summarize", "Explain", "Translate"].map((label) => (
                <li key={label}>
                    <button className="border-border h-8 rounded-full border px-3.5 text-sm" type="button">
                        {label}
                    </button>
                </li>
            ))}
        </ul>
    </div>
);

/** A new chat that offers the page being read, at the side panel's width. */
export const PanelNewChatWithPage: Story = {
    args: {
        composerCardSlot: PAGE_CARD,
        composerPlaceholder: "Ask about this page…",
        emptyState: QUICK_ACTIONS,
        header: START_HEADER,
        messages: [],
        thread: { ...THREAD, title: undefined },
    },
    parameters: { layout: "fullscreen", phone: true },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("button", { name: "Remove page" })).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Summarize" })).toBeVisible();
    },
};

/** A page that cannot be read: no card, a plain headline, no quick actions. */
export const PanelNewChatNoPage: Story = {
    args: {
        composerPlaceholder: "Ask anything…",
        emptyState: (
            <div className="flex h-full flex-col justify-end gap-3 px-4 pb-4">
                <h2 className="text-2xl leading-tight font-medium tracking-tight text-balance">What are we making today?</h2>
            </div>
        ),
        header: START_HEADER,
        messages: [],
        thread: { ...THREAD, title: undefined },
    },
    parameters: { layout: "fullscreen", phone: true },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("heading", { name: "What are we making today?" })).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Summarize" })).toBeNull();
    },
};

/** An open chat, at the side panel's width: back, the title and New chat on top. */
export const PanelOpenChat: Story = {
    args: { composerStrip: <span className="text-muted-foreground px-2.5 text-xs">Attach this page</span>, onBack: fn(), onNewChat: fn() },
    parameters: { layout: "fullscreen", phone: true },
};

/** A reply runs: Replying and Stop on the tray's top edge. */
export const PanelReplying: Story = {
    args: {
        isStreaming: true,
        messages: [...MESSAGES, { id: "m3", parts: [{ text: "Is there a limit per day?", type: "text" }], role: "user" }],
        onBack: fn(),
        onNewChat: fn(),
        onStop: fn(),
    },
    parameters: { layout: "fullscreen", phone: true },
};

export const EarlierMessages: Story = { args: { hasMoreMessages: true, onLoadMoreMessages: fn() } };
