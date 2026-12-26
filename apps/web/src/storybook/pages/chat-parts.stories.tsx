import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import { VOICE_NOTE_SAMPLE_RATE, voiceNoteWav } from "@neore/client-runtime";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import usePresentationViewerStore from "@/features/slides/hooks/use-presentation-viewer-store";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { ago, DAY, HOUR, MINUTE } from "@/storybook/clock";
import type { ChatMessage } from "@/storybook/fixtures/chat";
import { assistantMessage, chatFixtures, STREAM_ID, thread, THREAD_IDS, userMessage } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { OWNER } from "@/storybook/fixtures/owner";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

const PAGE_WAIT = { timeout: 8000 } as const;

type Part = ChatMessage["parts"][number];

/** A reply whose parts are the given ones, after an opening line of text. */
const reply = (text: string, order: number, parts: unknown[]): ChatMessage => {
    const base = assistantMessage(text, order);

    return { ...base, parts: [...base.parts, ...(parts as Part[])] } as ChatMessage;
};

const DOCUMENT_ID = "0193c1b2-7d1e-7a3c-9f00-0000000000d1";
const PRESENTATION_ID = "0193c1b2-7d1e-7a3c-9f00-0000000000e1";

const CODE = [
    "export const tracks = [",
    '    { name: "onboarding", owner: "Ada", due: "2026-12-11" },',
    '    { name: "billing", owner: "Sam", due: "2026-12-18" },',
    '    { name: "docs", owner: "Grace", due: "2026-12-18" },',
    "] as const;",
    "",
    "export const overdue = (today: Date) => tracks.filter((track) => new Date(track.due) < today);",
].join("\n");

const TEXT = [
    "# Launch checklist",
    "",
    "- Freeze the feature list",
    "- Write the rollout plan",
    "- Bug bash with the whole team",
    "",
    "Owners are named in the plan.",
].join("\n");

const documentFixture = (kind: "code" | "text") =>
    lunora(api.agent.documents.getDocument, {
        _creationTime: ago(DAY),
        _id: DOCUMENT_ID,
        canEdit: true,
        content: kind === "code" ? CODE : TEXT,
        kind,
        language: kind === "code" ? "typescript" : undefined,
        ownsThread: true,
        status: "idle",
        threadId: THREAD_IDS.main,
        title: kind === "code" ? "launch-tracks.ts" : "Launch checklist",
        userId: OWNER,
        version: 2,
    } as unknown as ReturnOf<typeof api.agent.documents.getDocument>);

const documentCard = (kind: "code" | "text", order: number): ChatMessage =>
    reply("I put the plan in a document you can edit.", order, [
        {
            output: { documentId: DOCUMENT_ID, kind, threadId: THREAD_IDS.main, title: kind === "code" ? "launch-tracks.ts" : "Launch checklist", version: 2 },
            state: "output-available",
            toolCallId: `call_doc_${kind}`,
            type: "tool-createDocument",
        },
    ]);

const meta = {
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/$threadId", route: ThreadRoute },
        ],
        url: `/chat/${THREAD_IDS.main}`,
    },
    component: StoryPage,
    parameters: {
        layout: "fullscreen",
        msw: { handlers: { gateway: gatewayModelsHandler(), lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()) } },
    },
    title: "Pages/Chat parts",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

const withMessages = (messages: ChatMessage[], ...extra: ReturnType<typeof lunora>[]) => {
    return {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ messages }),
                    lunora(api.chat.goals.functions.getPinnedGoal, null),
                    ...extra,
                ),
            },
        },
    };
};

/** A tool call that waits for the owner: the request, what it will send, and the answers. */
export const ToolApproval: Story = {
    // The request is a chunk of its own, and this is the first story of the file. Loaded before the play, so that building it does not
    // count against the wait for the button.
    loaders: [async () => await import("@/features/chat/thread/tool-approval")],
    parameters: withMessages([
        userMessage("Check the docs for the billing webhook and summarise the retry rules.", 0),
        reply("I need to read the docs site for that.", 0, [
            {
                approval: { id: "approval_1" },
                input: { query: "billing webhook retry policy", site: "docs.example.com" },
                state: "approval-requested",
                toolCallId: "call_approval_1",
                type: "tool-searchDocs",
            },
        ]),
    ]),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Approve searchDocs once" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

const QUESTIONS = {
    approval: { id: "ask_1" },
    input: {
        questions: [
            { choices: ["Friday", "Monday"], question: "When should it go out?" },
            { choices: ["Customers", "The team", "Both"], multiSelect: true, question: "Who gets the email?" },
        ],
    },
    state: "approval-requested",
    toolCallId: "call_ask_1",
    type: "tool-askUser",
};

const REQUESTS = { name: "Requests waiting for you" };

/** Two requests at once: they wait in the tray above the message box, the oldest first, and the transcript links to them. */
export const RequestsInTray: Story = {
    parameters: withMessages([
        userMessage("Plan the launch email.", 0),
        reply("I need two things from you.", 0, [
            {
                approval: { id: "approval_2" },
                input: { query: "launch email templates", site: "docs.example.com" },
                state: "approval-requested",
                toolCallId: "call_approval_2",
                type: "tool-searchDocs",
            },
            QUESTIONS,
        ]),
    ]),
    play: async ({ canvas }) => {
        const tray = within(await canvas.findByRole("region", REQUESTS, PAGE_WAIT));

        await waitFor(() => expect(tray.getAllByRole("group")).not.toHaveLength(0), PAGE_WAIT);
        await expect(await tray.findByRole("button", { name: "Approve searchDocs once" }, PAGE_WAIT)).toBeVisible();
        await expect(await tray.findByRole("radio", { name: "Friday" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.getAllByRole("button", { name: "Go to the request" })).toHaveLength(2);
    },
};

/** A question card answered from the keyboard: with nothing focused, each number picks the choice it stands beside. */
export const NumberedQuestions: Story = {
    parameters: withMessages([userMessage("Plan the launch email.", 0), reply("Two questions first.", 0, [QUESTIONS])]),
    play: async ({ canvas }) => {
        const tray = within(await canvas.findByRole("region", REQUESTS, PAGE_WAIT));
        const monday = await tray.findByRole("radio", { name: "Monday" }, PAGE_WAIT);

        (document.activeElement as HTMLElement | null)?.blur();
        // A card's keys count from half a second after it shows, so the press is repeated until it does.
        await waitFor(async () => {
            if (!(monday as HTMLInputElement).checked) {
                await userEvent.keyboard("2");
            }

            await expect(monday).toBeChecked();
        }, PAGE_WAIT);
        await userEvent.keyboard("35");
        await expect(tray.getByRole("checkbox", { name: "Customers" })).toBeChecked();
        await expect(tray.getByRole("checkbox", { name: "Both" })).toBeChecked();
        await expect(tray.getByRole("button", { name: "Send answer" })).toBeEnabled();
    },
};

// The hidden connector name follows the visible text after a space, so match the name's start and end.
const SIGN_IN_NOTION = /^Sign in\s*, Notion$/u;
const WITHOUT_NOTION = /^Continue without it\s*, Notion$/u;
const CONTINUE_NOTION = /^Continue\s*, Notion$/u;

/** A connector tool paused because its sign-in went bad mid-run: the card asks for the sign-in, or to go on without the connector. */
const signInRequest = (signedIn: boolean) =>
    withMessages(
        [
            userMessage("Find the launch notes in Notion.", 0),
            reply("I will search Notion for them.", 0, [
                {
                    approval: { id: "approval_sign_in" },
                    input: { query: "launch notes" },
                    state: "approval-requested",
                    toolCallId: "call_sign_in",
                    type: "tool-mcp_Notion__search",
                },
            ]),
        ],
        lunora(api.chat.connector_sign_in_request.getConnectorSignInRequest, {
            name: "Notion",
            signedIn,
            slug: "notion",
            source: "connector",
            state: "open",
        }),
        lunora(api.connectors.signed_out.listMySignedOutConnectors, signedIn ? [] : [{ kind: "signed_out", name: "Notion", slug: "notion" }]),
        lunora(api.connectors.user_connectors.listConnectorCatalog, []),
        lunora(api.devices.relay_flags.getRelayFlags, { agentSignInRelay: false, connectorSignInCard: true }),
    );

export const ConnectorSignInRequest: Story = {
    parameters: signInRequest(false),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("group", { name: "Notion needs you to sign in again" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.getByRole("button", { name: SIGN_IN_NOTION })).toBeInTheDocument();
        await expect(canvas.getByRole("button", { name: WITHOUT_NOTION })).toBeInTheDocument();
    },
};

/** The same request after the person signed in again: the card says so and offers Continue. */
export const ConnectorSignedInAgain: Story = {
    parameters: signInRequest(true),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: CONTINUE_NOTION }, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.getByText("Signed in. Continue when you are ready")).toBeInTheDocument();
    },
};

/** Finished tool calls: one the quick check let run, one that read a page, one that failed. */
export const ToolCalls: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("fetchPage", undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByText("Approved automatically", { exact: false }, PAGE_WAIT)).toBeInTheDocument();
    },
    parameters: withMessages([
        userMessage("Look up the retry rules and the rate limits.", 0),
        reply("Here is what I found.", 0, [
            {
                callProviderMetadata: { neore: { autoApproval: { by: "quick-check", reason: "It only reads a public docs page." } } },
                input: { query: "billing webhook retry policy" },
                output: { results: [{ title: "Webhook retries", url: "https://docs.example.com/webhooks" }] },
                state: "output-available",
                toolCallId: "call_ok",
                type: "tool-searchDocs",
            },
            {
                errorText: "Request timed out after 10 s",
                input: { url: "https://status.example.com" },
                state: "output-error",
                toolCallId: "call_err",
                type: "tool-fetchPage",
            },
            { state: "input-available", input: { query: "rate limits" }, toolCallId: "call_run", type: "tool-searchDocs" },
        ]),
    ]),
};

/** Opens every folded tool call of the reply. */
const openToolCalls = async (canvas: Parameters<NonNullable<Story["play"]>>[0]["canvas"], names: string[]): Promise<void> => {
    for (const name of names) {
        await userEvent.click(await canvas.findByRole("button", { name }, PAGE_WAIT));
    }
};

/** What tools were sent and answered, opened in a reply: an output left out of the page's read, and a failure, read like the others. */
export const ToolCallsOpen: Story = {
    play: async ({ canvas }) => {
        await openToolCalls(canvas, ["searchDocs", "fetchPage", "readFile"]);
        await expect(await canvas.findByText(/Retries stop after 24 hours/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText("Request timed out after 10 s")).toBeInTheDocument();
    },
    parameters: withMessages(
        [
            userMessage("Look up the retry rules.", 0),
            reply("Here is what I found.", 0, [
                {
                    input: { query: "billing webhook retry policy" },
                    output: { results: [{ title: "Webhook retries", url: "https://docs.example.com/webhooks" }] },
                    state: "output-available",
                    toolCallId: "call_open_ok",
                    type: "tool-searchDocs",
                },
                {
                    errorText: "Request timed out after 10 s",
                    input: { url: "https://status.example.com" },
                    state: "output-error",
                    toolCallId: "call_open_err",
                    type: "tool-fetchPage",
                },
                {
                    input: { path: "docs/webhooks.md" },
                    outputRef: { messageId: "message_open", threadId: THREAD_IDS.main, toolCallId: "call_open_ref" },
                    state: "output-available",
                    toolCallId: "call_open_ref",
                    type: "tool-readFile",
                },
            ]),
        ],
        lunora(api.chat.functions.getToolOutput, { output: "Retries stop after 24 hours." }),
    ),
};

/** Code that ran, with its warnings and errors, and what the browser read: each block of text on its own background. */
export const CodeAndBrowserResults: Story = {
    play: async ({ canvas }) => {
        await openToolCalls(canvas, ["Python"]);
        await expect(await canvas.findByText(/import pandas/u, undefined, PAGE_WAIT)).toBeVisible();
    },
    parameters: withMessages([
        userMessage("Sum the invoices, then read the status page.", 0),
        reply("The total is 1,240.50.", 0, [
            {
                input: { code: "import pandas as pd\nprint(pd.read_csv('invoices.csv').amount.sum())" },
                output: {
                    error: "KernelInterrupted: the run was stopped",
                    results: [
                        { type: "text", value: "1240.5" },
                        { type: "error", value: "ValueError: could not convert 'n/a' to float" },
                    ],
                    stderr: "DtypeWarning: columns (3) have mixed types",
                    stdout: "1240.5",
                },
                state: "output-available",
                toolCallId: "call_code",
                type: "tool-codeExecution",
            },
            {
                input: { action: "extract" },
                output: { content: "All systems operational", success: true, title: "Status" },
                state: "output-available",
                toolCallId: "call_browser_ok",
                type: "tool-browser",
            },
            {
                input: { action: "navigate", url: "https://status.example.com" },
                output: { error: "The page did not answer", success: false },
                state: "output-available",
                toolCallId: "call_browser_err",
                type: "tool-browser",
            },
        ]),
    ]),
};

/** A secret the agent sent, shown by its owner: the value can be read. */
export const SentSecretShown: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /^(Show|Reveal)/u }, PAGE_WAIT));
        await expect(await canvas.findByText("staging-token-1234", undefined, PAGE_WAIT)).toBeVisible();
    },
    parameters: withMessages(
        [
            userMessage("Make a deploy token for staging.", 0),
            reply("Here it is.", 0, [
                {
                    input: { file: "token.txt", name: "Deploy token", note: "For the staging deploy" },
                    output: { expiresAt: ago(-20 * HOUR), id: "sent_secret_1", status: "sent" },
                    state: "output-available",
                    toolCallId: "call_secret",
                    type: "tool-sendSecret",
                },
            ]),
        ],
        lunora(api.chat.sent_secrets.getSentSecret, { expiresAt: ago(-20 * HOUR), status: "ready" }),
        lunora(api.chat.sent_secrets.revealSentSecret, { value: "staging-token-1234" }),
    ),
};

const CODING_AGENT_RUN = {
    _id: "coding_run_1",
    agent: "claude_code",
    baseBranch: "main",
    canOpenPr: false,
    createdAt: ago(HOUR),
    diff: [
        "diff --git a/src/title.ts b/src/title.ts",
        "--- a/src/title.ts",
        "+++ b/src/title.ts",
        "@@ -1,3 +1,3 @@",
        " // Names a chat.",
        "-const size = text.length;",
        "+const size = [...text].length;",
        " save(size);",
        "",
    ].join("\n"),
    diffTruncated: false,
    error: null,
    log: "Reading src/title.ts\nAll tests pass",
    prPending: false,
    prompt: "Count the characters of a title, not its code units.",
    prUrl: null,
    repoUrl: "https://github.com/octo/hello.git",
    setupApprovalNeeded: null,
    setupFix: null,
    setupFixAllowed: false,
    setupFixRunId: null,
    setupFixRunIds: [],
    status: "succeeded",
    summary: "Titles count characters now.",
} as unknown as ReturnOf<typeof api.coding_agents.functions.getRunByToolCall>;

/** A coding agent's finished run in a reply, its log and its diff open: both keep their own colours inside the message's typography. */
export const CodingAgentRunOpen: Story = {
    // The run is a chunk of its own, see `ToolApproval`.
    loaders: [async () => await import("@/features/coding-agents/components/coding-agent-tool-view")],
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Log" }, PAGE_WAIT));
        await userEvent.click(canvas.getByRole("button", { name: "Changes (1 file)" }));
        await expect(await canvas.findByRole("log", { name: "Coding agent log" })).toBeVisible();

        const hunk = await canvas.findByText("@@ -1,3 +1,3 @@");

        // Clear of the message box: the contrast check skips text that something covers.
        hunk.scrollIntoView({ block: "center" });
        await expect(canvas.getByText("diff --git a/src/title.ts b/src/title.ts")).toBeVisible();
    },
    parameters: withMessages(
        [
            userMessage("Fix how titles are counted.", 0),
            reply("I handed this to the coding agent.", 0, [
                {
                    input: { prompt: "Count the characters of a title, not its code units." },
                    output: { runId: "coding_run_1" },
                    state: "output-available",
                    toolCallId: "call_coding",
                    type: "tool-delegateToCodingAgent",
                },
            ]),
        ],
        lunora(api.coding_agents.functions.getRunByToolCall, CODING_AGENT_RUN),
    ),
};

const TEAMMATE = "user_free";

/** The chat's people list as the owner reads it: one teammate with write access. Names only matter here; the address stays out of the page. */
const sharedWith = (name: string) =>
    lunora(api.chat.sharing.getThreadAccess, {
        isOwner: true,
        isPublic: false,
        permission: "admin",
        users: [{ email: "teammate@example.test", grantedAt: ago(DAY), name, permission: "write", userId: TEAMMATE }],
    } as unknown as ReturnOf<typeof api.chat.sharing.getThreadAccess>);

const teammateThread = (): ChatMessage[] => [
    userMessage("Help me plan the Q1 launch.", 0),
    assistantMessage("Here is a plan: scope, build, harden.", 0),
    { ...userMessage("Can you add owners to each track?", 1), userId: TEAMMATE } as ChatMessage,
    assistantMessage("Each track now has an owner and a due date.", 1, { userId: TEAMMATE } as Partial<ChatMessage>),
];

const SENT_BY = /^Sent by/;
const RUN_BY = /^Run by/;
const LONG_NAME = "Maximiliana Alexandrovna Featherstonehaugh-Wolfeschlegelstein";

/** A prompt a teammate wrote and the reply it started: the author is named, and so is the account the reply ran on. */
export const TeammatePromptAndReply: Story = {
    parameters: withMessages(teammateThread(), sharedWith("Sam Rivera")),
    play: async ({ canvas }) => {
        // The names come from the chat's people list, which can answer after the rows first render.
        await lunoraAnswered(api.chat.sharing.getThreadAccess);
        const sentBy = await canvas.findByText(SENT_BY, undefined, PAGE_WAIT);
        const runBy = await canvas.findByText(RUN_BY, undefined, PAGE_WAIT);

        await waitFor(() => expect(sentBy.textContent).toBe("Sent by Sam Rivera"), PAGE_WAIT);
        await waitFor(() => expect(runBy.textContent).toBe("Run by Sam Rivera, on their account"), PAGE_WAIT);
        // Only the owner's own prompt keeps the label that says it is theirs.
        await expect(canvas.getAllByText("Your message:", { exact: false })).toHaveLength(1);
    },
};

/** A name too long for a phone: it is cut to one line inside the sentence, which still reads in full to a screen reader. */
export const TeammateWithLongName: Story = {
    parameters: withMessages(teammateThread(), sharedWith(LONG_NAME)),
    play: async ({ canvas }) => {
        await lunoraAnswered(api.chat.sharing.getThreadAccess);
        const runBy = await canvas.findByText(RUN_BY, undefined, PAGE_WAIT);

        await waitFor(() => expect(runBy.textContent).toBe(`Run by ${LONG_NAME}, on their account`), PAGE_WAIT);
        // The prompt and the reply both name them.
        const names = canvas.getAllByText(LONG_NAME, { selector: "bdi" });

        for (const name of names) {
            await expect(name).toHaveAttribute("dir", "auto");
        }
    },
};

/** The owner watches a reply a teammate started: whose account it is on stands beside the stop button. */
export const TeammateReplyRunning: Story = {
    parameters: withMessages(
        [userMessage("Help me plan the Q1 launch.", 0), { ...userMessage("Can you add owners to each track?", 1), userId: TEAMMATE } as ChatMessage],
        sharedWith("Sam Rivera"),
        lunora(api.chat.streaming.getActiveStreamForThread, { startedBy: TEAMMATE, streamId: STREAM_ID } as unknown as ReturnOf<
            typeof api.chat.streaming.getActiveStreamForThread
        >),
    ),
    play: async ({ canvas }) => {
        await lunoraAnswered(api.chat.sharing.getThreadAccess);
        const status = await canvas.findByRole("group", { name: "Composer status" }, PAGE_WAIT);

        await waitFor(() => expect(status).toHaveTextContent("Run by Sam Rivera, on their account"), PAGE_WAIT);
    },
};

/** A teammate's message waits above the composer of the reply's owner: whole, with both answers and the time left. */
export const TeammateMessageWaiting: Story = {
    parameters: withMessages(
        [userMessage("Help me plan the Q1 launch.", 0)],
        sharedWith("Sam Rivera"),
        lunora(api.chat.streaming.getActiveStreamForThread, {
            heldSteers: [
                { authorId: TEAMMATE, id: `${TEAMMATE}:s1`, text: "Can you add owners to each track, and flag the one that is late?", windowMs: 8000 },
            ],
            streamId: STREAM_ID,
        } as unknown as ReturnOf<typeof api.chat.streaming.getActiveStreamForThread>),
        lunora(api.chat.teammate_steering.ackHeldSteer, () => {
            return { now: Date.now(), open: [{ id: `${TEAMMATE}:s1`, seenAt: Date.now(), windowMs: 8000 }] };
        }),
    ),
    play: async ({ canvas }) => {
        await lunoraAnswered(api.chat.sharing.getThreadAccess);

        await expect(await canvas.findByText("Can you add owners to each track, and flag the one that is late?", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Don't add" })).toBeEnabled();
        await expect(canvas.getByRole("button", { name: "Add now" })).toBeEnabled();
    },
};

/** The canvas side panel with a code document, next to the thread that made it. */
export const CanvasCode: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("region", { name: "Canvas" }, PAGE_WAIT)).toBeInTheDocument();
    },
    beforeEach: () => {
        useChatUIStore.getState().openCanvas(DOCUMENT_ID, THREAD_IDS.main);

        return () => useChatUIStore.getState().closeCanvas();
    },
    parameters: withMessages([userMessage("Write the tracks as code.", 0), documentCard("code", 0)], documentFixture("code")),
};

/** The canvas with a text document. */
export const CanvasText: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("region", { name: "Canvas" }, PAGE_WAIT)).toBeInTheDocument();
    },
    beforeEach: () => {
        useChatUIStore.getState().openCanvas(DOCUMENT_ID, THREAD_IDS.main);

        return () => useChatUIStore.getState().closeCanvas();
    },
    parameters: withMessages([userMessage("Write the launch checklist.", 0), documentCard("text", 0)], documentFixture("text")),
};

const slide = (slideNumber: number, title: string, body: string) => {
    return {
        _creationTime: ago(HOUR),
        _id: `slide_${String(slideNumber)}`,
        createdAt: ago(HOUR),
        htmlContent: `<div style="display:flex;flex-direction:column;justify-content:center;height:100%;padding:120px;background:#f5f5f0;color:#18181b"><h1 style="font-size:96px;margin:0 0 32px">${title}</h1><p style="font-size:44px;margin:0;color:#52525b">${body}</p></div>`,
        presentationId: PRESENTATION_ID,
        slideNumber,
        title,
        updatedAt: ago(HOUR),
    };
};

/** The full-screen slide viewer over the chat. */
export const Slides: Story = {
    play: async () => {
        await expect(await screen.findByRole("dialog", { name: "Q1 launch" }, PAGE_WAIT)).toBeInTheDocument();
    },
    beforeEach: () => {
        usePresentationViewerStore.getState().openPresentation(PRESENTATION_ID, 1);

        return () => usePresentationViewerStore.getState().closePresentation();
    },
    parameters: withMessages(
        [
            userMessage("Make a three-slide deck for the launch.", 0),
            reply("The deck is ready.", 0, [
                {
                    output: { presentationId: PRESENTATION_ID, slideCount: 3, styleName: "Paper", title: "Q1 launch" },
                    state: "output-available",
                    toolCallId: "call_deck",
                    type: "tool-createPresentation",
                },
            ]),
        ],
        lunora(api.chat.slides.functions.getPresentation, {
            _creationTime: ago(HOUR),
            _id: PRESENTATION_ID,
            createdAt: ago(HOUR),
            name: "q1-launch",
            status: "complete",
            styleName: "Paper",
            threadId: THREAD_IDS.main,
            title: "Q1 launch",
            totalSlides: 3,
            updatedAt: ago(HOUR),
            userId: OWNER,
        } as unknown as ReturnOf<typeof api.chat.slides.functions.getPresentation>),
        lunora(api.chat.slides.functions.getPresentationSlides, [
            slide(1, "Q1 launch", "Six weeks, three engineers"),
            slide(2, "Scope", "Freeze the list in week two"),
            slide(3, "Rollout", "A staged release from week five"),
        ] as unknown as ReturnOf<typeof api.chat.slides.functions.getPresentationSlides>),
    ),
};

const INBOX = [
    {
        _id: "n1",
        body: "Deploy the preview to staging?",
        createdAt: ago(10 * MINUTE),
        link: "/chat/t1",
        read: false,
        title: "Deploy the preview",
        type: "tool_approval",
    },
    { _id: "n2", createdAt: ago(HOUR), outcome: "success", read: false, title: "Weekly report", type: "task" },
    { _id: "n3", createdAt: ago(5 * HOUR), outcome: "failure", read: true, title: "Nightly eval", type: "eval" },
    { _id: "n4", body: "Your export is ready to download.", createdAt: ago(DAY), read: true, title: "Data export", type: "data_export" },
] as const;

/** The notifications popover opened from the sidebar rail. */
export const NotificationsOpen: Story = {
    parameters: withMessages(
        [userMessage("Hello", 0), assistantMessage("Hi, how can I help?", 0)],
        lunora(api.notifications.functions.getNotificationInbox, {
            items: INBOX,
            unreadCount: 2,
        } as unknown as ReturnOf<typeof api.notifications.functions.getNotificationInbox>),
    ),
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /Notifications, 2 unread/ }, PAGE_WAIT));
        await expect(await screen.findByText("Mark all read", undefined, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** Two quiet seconds in the format a voice note is recorded in. */
const recordingUrl = (): string => {
    const wav = voiceNoteWav([new Uint8Array(2 * 2 * VOICE_NOTE_SAMPLE_RATE)]);

    return URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
};

/** A sent voice note: the recording to play, and under it what was said. */
export const VoiceNote: Story = {
    parameters: withMessages([
        {
            ...userMessage("", 0),
            parts: [
                {
                    providerMetadata: { neore: { voiceTranscript: true } },
                    text: "Can you move the launch review to Thursday and ask Grace whether the docs are ready?",
                    type: "text",
                },
                { filename: "voice-note.wav", mediaType: "audio/wav", type: "file", url: recordingUrl() },
            ],
        } as ChatMessage,
        assistantMessage("Done. The review is on Thursday, and I asked Grace about the docs.", 0),
    ]),
    play: async ({ canvas }) => {
        const transcript = await canvas.findByText(/move the launch review to Thursday/, undefined, PAGE_WAIT);

        // The page fades in.
        await waitFor(() => expect(transcript).toBeVisible(), PAGE_WAIT);
        await expect(await canvas.findByRole("button", { name: "Play" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** The model picker opened from the composer. */
export const ModelPickerOpen: Story = {
    play: async ({ canvas }) => {
        const [button] = await canvas.findAllByRole("button", { name: "Model: Claude Sonnet 4.5" }, PAGE_WAIT);

        await userEvent.click(button as HTMLElement);
        await userEvent.click(await screen.findByRole("button", { name: "All models" }, PAGE_WAIT));
        // The name is also on the composer's model button: wait for the picker's own option.
        await expect(await screen.findByRole("option", { name: /Claude Sonnet 4\.5/ }, PAGE_WAIT)).toBeInTheDocument();
    },
};

/**
 * Every card a reply can end up with, opened: a tool call that ran unasked, code that ran, the files and the secret it left, the questions the
 * agent asked and its usage limit. None of them is message text, so none takes the spacing and bullets of a Markdown reply.
 */
export const CardsInAReply: Story = {
    play: async ({ canvas }) => {
        for (const name of ["searchDocs", "Python"]) {
            await userEvent.click(await canvas.findByRole("button", { name }, PAGE_WAIT));
        }

        const questions = await canvas.findByRole("list", { name: "Questions the agent asked" }, PAGE_WAIT);

        await expect(getComputedStyle(questions).listStyleType).toBe("none");
        await expect(getComputedStyle(questions).paddingInlineStart).toBe("0px");
        await canvas.findByRole("button", { name: "Switch agent" }, PAGE_WAIT);
    },
    parameters: withMessages(
        [
            userMessage("Sum the invoices and make a deploy token.", 0),
            {
                ...reply("The total is 1,240.50, and the token is ready. What I looked at:\n\n- the invoices of October\n- the rounding rules", 0, [
                    {
                        callProviderMetadata: { neore: { autoApproval: { by: "quick-check", reason: "It only reads a public docs page." } } },
                        input: { query: "rounding rules" },
                        output: { results: ["Round once, at the end"] },
                        state: "output-available",
                        toolCallId: "call_cards_search",
                        type: "tool-searchDocs",
                    },
                    {
                        input: { code: "print(total)" },
                        output: {
                            files: [{ mediaType: "text/csv", name: "totals.csv", size: 2048, url: "https://files.example.com/totals.csv" }],
                            results: [],
                            skippedFiles: [{ name: "raw-export.bin", reason: "too-large" }],
                            stderr: "",
                            stdout: "1240.5",
                        },
                        state: "output-available",
                        toolCallId: "call_cards_code",
                        type: "tool-codeExecution",
                    },
                    {
                        input: { file: "token.txt", name: "Deploy token", note: "For the staging deploy" },
                        output: { expiresAt: ago(-20 * HOUR), id: "sent_secret_cards", status: "sent" },
                        state: "output-available",
                        toolCallId: "call_cards_secret",
                        type: "tool-sendSecret",
                    },
                ]),
                hostQuestions: [
                    { answers: [{ question: "Which currency?", selected: ["Euro"] }], message: "Before I sum them up", requestId: "q1", state: "answered" },
                    { message: "Should refunds count?", requestId: "q2", state: "expired" },
                ],
                usageLimit: { resetAt: ago(-2 * HOUR) },
            } as ChatMessage,
        ],
        lunora(api.chat.sent_secrets.getSentSecret, { expiresAt: ago(-20 * HOUR), status: "ready" }),
        lunora(api.acp.usage_limit_offer.getUsageLimitOffer, {
            agentKey: "claude-code",
            agentLabel: "Claude Code",
            deviceId: "device_nova",
            folderId: "folder_billing",
            kind: "switch",
        }),
        lunora(api.devices.functions.listDevices, []),
        lunora(api.chat.composite.getResumableThreadIds, { complete: true, threadIds: [] }),
        lunora(api.chat.sharing.listThreadsSharedWithMe, { continueCursor: null, isDone: true, page: [] }),
    ),
};

/** A coding agent at work: its plan and its tool calls, live under the reply being written. */
export const AgentAtWork: Story = {
    parameters: {
        // The host composer's textarea carries `role="combobox"` (axe `aria-allowed-role`), as in `HostThreadHeader`. Axe checks the messages.
        a11y: { context: { include: [".message-list"] } },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        activeStream: { hostState: "running" },
                        messages: [userMessage("Fix the rounding and test it.", 0)],
                        streamBody: () =>
                            ({
                                hostActivity: {
                                    plan: [
                                        { content: "Read the rounding code", priority: "high", status: "completed" },
                                        { content: "Write a failing test", priority: "high", status: "in_progress" },
                                        { content: "Update the docs", priority: "low", status: "pending" },
                                    ],
                                    tools: [
                                        {
                                            exit: { code: 1 },
                                            id: "t1",
                                            output: "FAIL src/billing/invoice.test.ts",
                                            status: "failed",
                                            title: "pnpm test",
                                            toolKind: "execute",
                                        },
                                        { id: "t2", status: "in_progress", title: "Edit src/billing/invoice.ts", toolKind: "edit" },
                                    ],
                                },
                                reasoning: "",
                                status: "streaming",
                                text: "The test fails as expected.",
                            }) as never,
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Fix the rounding" } as Parameters<typeof thread>[0]),
                    }),
                    lunora(api.acp.functions.getHostSession, null),
                    lunora(api.acp.functions.getThreadCapabilities, null),
                    lunora(api.acp.handoff.getHandoffWork, null),
                    lunora(api.devices.functions.listDevices, []),
                    lunora(api.chat.composite.getResumableThreadIds, { complete: true, threadIds: [] }),
                    lunora(api.chat.sharing.listThreadsSharedWithMe, { continueCursor: null, isDone: true, page: [] }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        const calls = within(await canvas.findByRole("region", { name: "The agent's tool calls" }, PAGE_WAIT)).getByRole("list");

        await expect(getComputedStyle(calls).listStyleType).toBe("none");
        await expect(getComputedStyle(calls).paddingInlineStart).toBe("0px");
    },
};
