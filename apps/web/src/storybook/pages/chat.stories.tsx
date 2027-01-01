import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { onlineManager } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { useCommandDialogStore } from "@/components/command-dialog-store";
import { CHAT_WIDTH_ATTRIBUTE } from "@/features/appearance/lib/display-preferences";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { useFanOutStore } from "@/features/chat/fan-out/fan-out-store";
import { useGoalComposer } from "@/features/chat/goal/goal-store";
import type { HostWorktreeInfo } from "@/features/chat/host/host-worktree";
import { useBoundDraftStore } from "@/features/chat/split/composer-drafts";
import { isDesktopNow } from "@/features/chat/split/desktop-layout";
import { initialSplitLayout } from "@/features/chat/split/split-layout";
import { useSplitLayoutStore } from "@/features/chat/split/split-layout-store";
import { currentAccount } from "@/features/chat/thread/account-identity";
import { useDraftTaskStore } from "@/features/chat/thread/draft-task-store";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatIndexRoute } from "@/routes/(chat)/chat/index";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { ago, DAY, HOUR, MINUTE } from "@/storybook/clock";
import {
    ADDS_TESTS,
    CHECK_FAILED,
    CHECK_NOT_RUN,
    CHECK_PASSED,
    HANDLES_REFUNDS,
    NO_DIFF_KEPT,
    REVIEW,
    REVIEWED_WORK,
    ROUNDS_ONCE,
    SEVERAL_FILES,
    STEPS_DONE,
    STEPS_ONE_FAILED,
    STEPS_STOPPED,
} from "@/storybook/fixtures/agent-review";
import type { ChatMessage } from "@/storybook/fixtures/chat";
import { assistantMessage, chatFixtures, CONVERSATION, pageOf, streamingBody, thread, THREAD_IDS, userMessage } from "@/storybook/fixtures/chat";
import { gatewaySendHandlers } from "@/storybook/fixtures/gateway";
import { tasksFixtures } from "@/storybook/fixtures/library";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { ownedBy } from "@/storybook/fixtures/owner";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { uploadHandlers } from "@/storybook/fixtures/uploads";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { animationsEnded, expectInPage, PHONE, pressable } from "@/storybook/play";

// Page data arrives after the route loads; under a loaded machine that can outlast the 1 s default of `find*`.
const PAGE_WAIT = { timeout: 5000 } as const;
// The state a story names (a stream's text, a pause, a banner) follows the page's first load and its polling.
const STATE_WAIT = { timeout: 15_000 } as const;

/**
 * The connection banner slides and fades in; axe must read its colours at full opacity, not blended mid-fade with what is
 * behind it.
 */
const bannerShown = async (banner: HTMLElement) => {
    await waitFor(() => expect(getComputedStyle(banner).opacity).toBe("1"), STATE_WAIT);
};

/**
 * The page has finished fading in: the composer, the header and the rest animate in over a few hundred milliseconds, and axe
 * must read their settled colours, not ones blended mid-fade. First the page itself (its route loads after `play` starts) and
 * its data, then every animation that ends (an endless spinner never does), not a fixed time, which a loaded machine outlasts.
 */
const settle = async (canvas: { findByRole: (role: string, options: { name: string }, waitOptions: typeof PAGE_WAIT) => Promise<HTMLElement> }) => {
    await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);
    await lunoraIdle();
    await waitFor(() => {
        const fading = document
            .getAnimations()
            .filter((animation) => animation.playState === "running" && animation.effect?.getComputedTiming().iterations !== Infinity);

        expect(fading).toHaveLength(0);
    }, STATE_WAIT);
};

/** Opens the menu under a message. */
const openMessageMenu = async (message: HTMLElement): Promise<void> => {
    await userEvent.hover(message);
    await userEvent.click(within(message).getByRole("button", { name: "Message actions" }));
    await animationsEnded(await within(document.body).findByRole("menu"));
};

/** The chat: the real `(chat)` layout (sidebar, header, command palette) and the thread page. */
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
        // Axe runs on the whole page in every mode. Code blocks take the block's foreground colour (see the
        // `[data-streamdown="code-block-body"]` rule in `packages/ui/src/global.css`).
        layout: "fullscreen",
        msw: { handlers: { gateway: gatewayModelsHandler(), lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()) } },
    },
    title: "Pages/Chat",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Thread: Story = {
    play: async ({ canvas }) => {
        // Named (it had no accessible name before these stories); its fade-in can outlast the query.
        await expect(await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT)).toBeInTheDocument();
        // The composer's controls had no accessible name before these stories (#548).
        await expect(await canvas.findAllByRole("button", { name: "Model: Claude Sonnet 4.5" }, PAGE_WAIT)).not.toHaveLength(0);
        // What is used now and then sits in the More popup on every size, which renders outside the canvas.
        const options = await canvas.findByRole("button", { name: "More options" }, PAGE_WAIT);

        // Only in the popup: the tray itself must not also carry them.
        await expect(canvas.queryByRole("combobox", { name: /^Response language:/ })).not.toBeInTheDocument();
        await expect(canvas.queryByRole("button", { name: /tokens used/ })).not.toBeInTheDocument();

        await userEvent.click(options);

        const dialog = await within(document.body).findByRole("dialog", { name: "More options" });

        // The popup fades in: wait for it, so the visibility check does not race its zero-opacity first frame.
        await animationsEnded(dialog);
        await expect(await within(dialog).findByRole("combobox", { name: "Response language: English (US)" })).toBeVisible();
        await expect(await within(dialog).findByRole("button", { name: /tokens used/ })).toBeVisible();
    },
};

/** Under a reply stand copy, regenerate and one menu, which holds everything else. */
export const ReplyMenu: Story = {
    play: async ({ canvas }) => {
        await settle(canvas);

        const text = await canvas.findByText(/^Done: each track has an owner/u, undefined, STATE_WAIT);
        const reply = text.closest<HTMLElement>("[data-message-id]");

        if (reply === null) {
            throw new Error("the reply is not in a message row");
        }

        await openMessageMenu(reply);

        const names = within(reply)
            .getAllByRole("button", { hidden: true })
            .map((button) => button.getAttribute("aria-label") ?? button.textContent);

        await expect(names).toStrictEqual(["Copy", "Regenerate", "Message actions"]);

        for (const name of ["Copy as plain text", "Pin message", "Fork conversation", "Translate", "Save as eval case"]) {
            await expect(within(document.body).getByRole("menuitem", { name })).toBeVisible();
        }
    },
};

/** The person chose what stands under a reply beside the two that always do; what they chose is no longer in the menu. */
export const ReplyQuickButtons: Story = {
    beforeEach: () => {
        useUIStateStore.getState().setUserPreferences({ quickEntries: { reply: ["pin", "fork", "readAloud", "translate"] } });

        return () => {
            useUIStateStore.getState().setUserPreferences({ quickEntries: undefined });
        };
    },
    play: async ({ canvas }) => {
        await settle(canvas);

        const text = await canvas.findByText("Want me to turn this into tasks?", undefined, STATE_WAIT);
        const reply = text.closest<HTMLElement>("[data-message-id]");

        if (reply === null) {
            throw new Error("the reply is not in a message row");
        }

        await openMessageMenu(reply);
        await expect(within(document.body).queryByRole("menuitem", { name: "Translate" })).not.toBeInTheDocument();
        await userEvent.click(within(document.body).getByRole("menuitem", { name: "Choose quick buttons…" }));

        const dialog = await within(document.body).findByRole("dialog", { name: "Buttons under a reply" });

        await animationsEnded(dialog);
        await expect(within(dialog).getByRole("checkbox", { name: "Translate" })).toBeChecked();
        await expect(within(dialog).getByText("4 of 4 picked")).toBeVisible();
    },
};

/** The composer's + menu with its voice note entry, in a chat that takes an upload and a send. */
export const RecordVoiceNote: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    lunora(api.chat.sensitive_terms_store.getSensitiveTerms, { terms: [] }),
                    lunora(api.file.finalizeChatUpload, { fileId: "0193c1b2-7d1e-7a3c-9f00-0000000000f1" as Id<"chatFiles">, url: "" }),
                ),
                send: gatewaySendHandlers({ messageId: "message_note", streamId: "stream_note", threadId: THREAD_IDS.main }),
                uploads: uploadHandlers(),
            },
        },
    },
    play: async ({ canvas }) => {
        await settle(canvas);

        const [add] = await canvas.findAllByRole("button", { name: "Add attachment" }, PAGE_WAIT);

        await userEvent.click(add as HTMLElement);

        const entry = await within(document.body).findByRole("menuitem", { name: "Record voice note" }, PAGE_WAIT);

        // The menu fades in.
        await waitFor(() => expect(entry).toBeVisible(), PAGE_WAIT);
    },
};

/** Dark mode on pure black (`data-dark-style`): text, borders and cards stay readable where every surface moves down to #000. */
export const PureBlack: Story = {
    beforeEach: () => {
        document.documentElement.dataset.darkStyle = "black";

        return () => {
            delete document.documentElement.dataset.darkStyle;
        };
    },
    globals: { theme: "dark" },
    play: async ({ canvas }) => {
        await settle(canvas);
        await expect(getComputedStyle(document.documentElement).getPropertyValue("--background").trim()).toBe("#000000");
    },
};

/** The browser's speech recognition: it hears one phrase as soon as it starts. Called with `new`. */
function createStoryRecognition() {
    const recognition = {
        abort: () => recognition.onend?.(),
        addEventListener: () => {},
        onend: null as (() => void) | null,
        onresult: null as ((event: unknown) => void) | null,
        start: () => {
            setTimeout(() => recognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: "Move the launch to Friday" }, isFinal: false }] }), 0);
        },
        stop: () => recognition.onend?.(),
    };

    return recognition;
}

/** A voice take running: its words are in the message box, with Stop and, beside it, the button that throws the take away. */
export const VoiceTake: Story = {
    beforeEach: () => {
        const speech = globalThis as { SpeechRecognition?: unknown };
        const real = speech.SpeechRecognition;

        speech.SpeechRecognition = createStoryRecognition;

        return () => {
            speech.SpeechRecognition = real;
            useChatUIStore.getState().clearComposer();
        };
    },
    // The button is a chunk of its own. Loaded before the play, so that building it does not count against the wait for the button.
    loaders: [async () => await import("@/features/chat/thread/composer-voice-input")],
    // No realtime token: the take runs on the browser's own recognition.
    parameters: { msw: { handlers: { speech: http.post("/api/scribe-token", () => new HttpResponse(null, { status: 404 })) } } },
    play: async ({ canvas }) => {
        await settle(canvas);
        await userEvent.click(await pressable(canvas, "Voice input"));

        const message = canvas.getByRole("textbox", { name: "Message" });

        await waitFor(() => expect(message).toHaveTextContent("Move the launch to Friday"), STATE_WAIT);
        await userEvent.click(await canvas.findByRole("button", { name: "Cancel voice input" }, STATE_WAIT));
        await waitFor(() => expect(message).not.toHaveTextContent("Move the launch"));

        // The state the story shows: a new take, still listening.
        await userEvent.click(await pressable(canvas, "Voice input"));
        await canvas.findByRole("button", { name: "Stop listening" }, STATE_WAIT);
    },
};

const ROUTE_PROMPT = "Draft the launch email";

/**
 * The route prompt is written into the composer even when this exact text was applied to the chat before. On the single-chat page
 * the composer does not remount per focus, so the once-per-chat guard that keeps a split pane's draft must not apply here.
 */
export const RoutePromptWrittenAgain: Story = {
    args: { url: `/chat/${THREAD_IDS.main}?initialMessage=${encodeURIComponent(ROUTE_PROMPT)}` },
    loaders: [
        () => {
            useChatUIStore.getState().clearComposer();
            useChatUIStore.getState().setAppliedInitialMessageKey(`${THREAD_IDS.main}\n${ROUTE_PROMPT}`);
        },
    ],
    play: async ({ canvas }) => {
        await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).toHaveTextContent(ROUTE_PROMPT), PAGE_WAIT);
        await settle(canvas);
    },
};

/**
 * Web search with research depth, a goal armed for the next message and tools that run without asking: the tray's bottom edge
 * names each of them once, on one row.
 */
export const StatusLineArmed: Story = {
    beforeEach: () => {
        useModelStore.getState().setSearchMode("web");
        useModelStore.getState().setResearchDepth("thorough");
        useGoalComposer.getState().setEnabled(true);

        return () => {
            useModelStore.getState().setSearchMode("chat");
            useModelStore.getState().setResearchDepth("balanced");
            useGoalComposer.getState().setEnabled(false);
        };
    },
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    lunora(api.chat.thread_state.getEffectivePermissionMode, "full"),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Web · Thorough" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByRole("button", { name: "Until done" }, STATE_WAIT)).toHaveAttribute("aria-pressed", "true");
        await expect(await canvas.findByRole("button", { name: "Permission mode: Full access" }, STATE_WAIT)).toBeInTheDocument();
        // Said once: no second line repeats what the strip shows.
        await expect(canvas.queryByRole("group", { name: "Composer status" })).not.toBeInTheDocument();
    },
};

/**
 * A pinned goal and a response language other than the person's own live in the More menu, so the button says so
 * (a mark and its name) and the status line shows that a goal will run, while the strip stays on one row.
 */
export const PinnedGoalMarked: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ thread: thread({ _id: THREAD_IDS.main, language: "de-DE" } as Parameters<typeof thread>[0]) }),
                    lunora(api.chat.goals.functions.getPinnedGoal, { maxRounds: 5, text: "Ship the launch checklist" }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: /^More options, a goal is pinned, response language: .+/ }, STATE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByText("A goal is pinned: run until done", undefined, STATE_WAIT)).toBeInTheDocument();
    },
};

/** Web search with depth and full access, no goal: the busiest strip that is not wrapped by a goal's own pills. */
export const StatusLineSearchFullAccess: Story = {
    beforeEach: () => {
        useModelStore.getState().setSearchMode("web");
        useModelStore.getState().setResearchDepth("thorough");

        return () => {
            useModelStore.getState().setSearchMode("chat");
            useModelStore.getState().setResearchDepth("balanced");
        };
    },
    parameters: StatusLineArmed.parameters,
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Web · Thorough" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByRole("button", { name: "Until done" }, STATE_WAIT)).toHaveAttribute("aria-pressed", "false");
        // The search suggestions fade in after the strip: axe reads them settled.
        await settle(canvas);
    },
};

/** 82% of the fixture model's 200k window: the level from which the meter stands in the tray. */
const FILLING_TOKENS = 164_000;

/** Every control of the tray stands on one line: none was pushed under the others. */
const expectOneRow = async (meter: HTMLElement) => {
    // The meter stands in a slot of its own in the tray.
    const strip = meter.closest("[data-tray-meter]")?.parentElement;
    const middles = [...(strip?.children ?? [])]
        .map((child) => child.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.height > 0)
        .map((box) => Math.round(box.top + box.height / 2));

    await expect(middles.length).toBeGreaterThan(2);
    await expect(Math.max(...middles) - Math.min(...middles)).toBeLessThanOrEqual(2);
};

/** The context is filling up: its meter stands in the tray beside More options, which no longer says it. */
export const ContextFilling: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ usedTokens: FILLING_TOKENS })),
            },
        },
    },
    play: async ({ canvas }) => {
        await settle(canvas);

        const meter = await canvas.findByRole("button", { name: /tokens used \(82\.0%\)$/u }, STATE_WAIT);

        await expect(meter).toBeVisible();
        await expect(canvas.getByRole("button", { name: "More options" })).toBeVisible();
        await expectOneRow(meter);
    },
};

/** The same on a phone: the ring alone, the model's name cut a little shorter, and the tray still on one row. */
export const ContextFillingPhone: Story = {
    ...PHONE,
    parameters: ContextFilling.parameters,
    play: async ({ canvas }) => {
        await settle(canvas);

        const meter = await canvas.findByRole("button", { name: /tokens used \(82\.0%\)$/u }, STATE_WAIT);

        await expectInPage(meter);
        // The ring alone: the numbers are in the accessible name, not drawn.
        await expect(within(meter).getByText(/^164K\/200K$/u)).not.toBeVisible();
        await expectOneRow(meter);
    },
};

/**
 * Wide chat (Settings > Appearance): the messages and the message box stand in one wider column. A phone is filled as before.
 */
export const WideChat: Story = {
    beforeEach: () => {
        document.documentElement.setAttribute(CHAT_WIDTH_ATTRIBUTE, "wide");

        return () => {
            document.documentElement.removeAttribute(CHAT_WIDTH_ATTRIBUTE);
        };
    },
    play: async ({ canvas }) => {
        await settle(canvas);

        const text = await canvas.findByText(/^Done: each track has an owner/u, undefined, STATE_WAIT);
        const field = await canvas.findByRole("textbox", { name: "Message" });
        const reply = text.closest<HTMLElement>("[data-message-id]");
        const tray = field.closest<HTMLElement>("[data-mode]");

        if (reply === null || tray === null) {
            throw new Error("the reply or the message box is not where it was");
        }

        const column = reply.getBoundingClientRect().width;

        await expect(Math.abs(column - tray.getBoundingClientRect().width)).toBeLessThanOrEqual(2);

        // The standard column is 65ch of the row's own font: wider than that wherever the window has the room.
        if (globalThis.innerWidth >= 1280) {
            const probe = reply.appendChild(document.createElement("div"));

            probe.style.width = "65ch";

            const standard = probe.getBoundingClientRect().width;

            probe.remove();
            await expect(column).toBeGreaterThan(standard + 50);
        }
    },
};

/** A bot's thread: the bot sets the model, said once in the status line, and the picker is locked. */
export const BotThread: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ thread: thread({ _id: THREAD_IDS.main, botId: "bot_weekly", title: "Weekly numbers" } as Parameters<typeof thread>[0]) }),
                    lunora(api.bots.functions.listBots, [
                        { _id: "bot_weekly", model: "anthropic/claude-sonnet-4.5", name: "Weekly Bot" },
                    ] as unknown as ReturnOf<typeof api.bots.functions.listBots>),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("The bot sets the model for this chat.", undefined, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** The pane-state read fails: the page says so, and the chat stays usable (its messages and composer do not depend on that read). */
export const PaneStateReadFails: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    lunoraError(api.chat.composite.getThreadPaneState, "INTERNAL", "Read failed", 500),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        // The thread reads its pane state only after first paint has settled (`useAfterFirstPaint`: browser idle, then 3 s),
        // so the alert arrives later than the page itself.
        await expect(await canvas.findByText("Could not load this chat's details.", undefined, STATE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** A reply streaming in from the gateway, word by word, with its reasoning first. */
export const Streaming: Story = {
    play: async ({ canvas }) => {
        // The streamed reply has started to render (its first line is in the body before the stream hangs).
        // The screen-reader log repeats that line, so it is left out of the match.
        await expect(await canvas.findByText(/Meet the new Neore/i, { ignore: ".sr-only *, script, style" }, STATE_WAIT)).toBeInTheDocument();
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        activeStream: {},
                        messages: [...CONVERSATION, userMessage("Now draft the announcement email.", 2)],
                        streamBody: streamingBody(
                            "Subject: Meet the new Neore\n\nHi there,\n\nToday we are launching onboarding, billing and docs in one release. Here is what changes for you, and what stays the same.",
                            { hang: true, reasoning: "Short, friendly, three things." },
                        ),
                    }),
                ),
            },
        },
    },
};

/** The provider answered 429: the reply waits and resumes on its own, with a countdown. */
export const RateLimitPaused: Story = {
    play: async ({ canvas }) => {
        // The visible line is aria-hidden; the sr-only announcement says "Rate limited by Anthropic. Retrying in about", with a period.
        await expect(await canvas.findByText(/^Rate limited by Anthropic, retrying in /, undefined, STATE_WAIT)).toBeInTheDocument();
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        activeStream: { pause: { provider: "anthropic", reason: "rate_limit", retryAt: ago(-2 * MINUTE), status: 429 } },
                        messages: [...CONVERSATION, userMessage("Now draft the announcement email.", 2)],
                    }),
                ),
            },
        },
    },
};

/** The last reply failed. */
export const FailedReply: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("The model provider returned an error. Try again.", undefined, STATE_WAIT)).toBeInTheDocument();
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        messages: [
                            ...CONVERSATION,
                            userMessage("Now draft the announcement email.", 2),
                            assistantMessage("", 2, { error: "The model provider returned an error. Try again.", status: "failed" }),
                        ],
                    }),
                ),
            },
        },
    },
};

/**
 * A chat whose permission is read-only, shown on the chat route, which still renders its composer for it. The read-only
 * view a share link opens is the public page, asserted in `shared-thread.stories`.
 */
export const ReadOnlyShare: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByText("Plan the Q1 product launch", undefined, STATE_WAIT)).not.toHaveLength(0);
        await settle(canvas);
    },
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ permission: "read" })) } },
    },
};

// Stateful, as the backend is: the pause shows up on the next read.
const weeklySchedule = { isPaused: false };

/** A chat a scheduled task writes into names it, with its next run and the way to pause and resume the schedule. */
export const ScheduledTask: Story = {
    beforeEach: () => {
        weeklySchedule.isPaused = false;
    },
    play: async ({ canvas }) => {
        const pause = await canvas.findByRole("button", { name: "Pause the schedule of Weekly numbers" }, STATE_WAIT);

        await expect(canvas.getByRole("link", { name: "Open the task Weekly numbers" })).toHaveAttribute("href", "/tasks?task=task_weekly");
        await userEvent.click(pause);
        await expect(await canvas.findByRole("button", { name: "Resume the schedule of Weekly numbers" }, STATE_WAIT)).toBeInTheDocument();
        await expect(canvas.getByText("Paused")).toBeInTheDocument();
        await settle(canvas);
    },
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    lunora(api.tasks.functions.getThreadTasks, () => [
                        {
                            _id: "task_weekly" as Id<"tasks">,
                            canPause: !weeklySchedule.isPaused,
                            lastEnd: null,
                            nextRunAt: weeklySchedule.isPaused ? null : ago(-2 * DAY),
                            paused: weeklySchedule.isPaused ? { byPerson: true, reason: "You paused this schedule." } : null,
                            repeats: true,
                            status: "done" as const,
                            title: "Weekly numbers",
                        },
                    ]),
                    lunora(api.tasks.functions.pauseTaskSchedule, () => {
                        weeklySchedule.isPaused = true;

                        return null;
                    }),
                ),
            },
        },
    },
};

/** The connection to the backend dropped: the banner at the top of the app. */
export const Reconnecting: Story = {
    play: async ({ canvas }) => {
        const banner = await canvas.findByText("Reconnecting to the server…", undefined, STATE_WAIT);

        await expect(banner).toBeInTheDocument();
        await bannerShown(banner);
    },
    // "connecting" reads as online until a socket has opened, and a story's socket never does, so the live status is "offline".
    parameters: { connection: "offline" },
};

export const Offline: Story = {
    // The event below also takes Query's page-wide `onlineManager` offline, which no later `online` event reaches once this
    // story's client has unmounted: put it back when the story ends.
    beforeEach: () => () => {
        onlineManager.setOnline(true);
    },
    play: async ({ canvas }) => {
        // The "offline" view comes from the browser's offline event, not the live status: fire it once the page has mounted.
        await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);
        globalThis.dispatchEvent(new Event("offline"));
        const banner = await canvas.findByText("Offline – reconnecting…", undefined, STATE_WAIT);

        await expect(banner).toBeInTheDocument();
        await bannerShown(banner);
    },
    parameters: { connection: "offline" },
};

/**
 * The story after `Offline` starts online: Query's `onlineManager` is one per page, so an `offline` event left standing pauses
 * every later story's queries and mutations in the same iframe (the Storybook UI keeps one for the whole session).
 */
export const OnlineAfterOffline: Story = {
    play: async ({ canvas }) => {
        await expect(onlineManager.isOnline()).toBe(true);
        await settle(canvas);
        await expect(canvas.queryByText("Offline – reconnecting…")).not.toBeInTheDocument();
    },
};

/** The composer's permission menu: each mode with what it allows, the widest one marked. */
export const PermissionMenuOpen: Story = {
    play: async ({ canvas }) => {
        await settle(canvas);
        const [trigger] = await canvas.findAllByRole("button", { name: /^Permission mode:/ }, PAGE_WAIT);

        await userEvent.click(trigger as HTMLElement);

        const menu = within(document.body);
        const full = await menu.findByRole("menuitemradio", { name: /Full access/ }, PAGE_WAIT);

        await waitFor(() => expect(full).toBeVisible());
        await expect(menu.getByRole("menuitemradio", { name: /Supervised/ })).toBeVisible();
        // The trigger names itself as a mode, not as a second bare "Auto" beside the model's toggle.
        await expect(trigger).toHaveTextContent("Mode: Auto");
    },
};

/**
 * The header keeps Share and the side panel; the rest is one labelled overflow menu. An ordinary chat has no "Link pull request"
 * button: it is offered on chats that run code on a computer, or once a pull request is linked.
 */
export const HeaderOverflowOpen: Story = {
    play: async ({ canvas }) => {
        await settle(canvas);
        await expect(canvas.queryByRole("button", { name: "Link pull request" })).not.toBeInTheDocument();

        const moreActions = await canvas.findByRole("button", { name: "More actions" }, PAGE_WAIT);

        // On a phone a long title shortens (its text truncates); it must not push the trigger past the screen's edge.
        await expect(moreActions.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
        await userEvent.click(moreActions);

        const menu = within(document.body);

        await waitFor(() => expect(menu.getByRole("button", { name: "Toggle theme" })).toBeVisible());
        await expect(menu.getByRole("button", { name: "Chat actions" })).toBeVisible();
        await expect(menu.getByRole("button", { name: "Knowledge base" })).toBeVisible();
    },
};

/** A chat that runs on a paired computer offers "Link pull request" next to its title. */
export const HostThreadHeader: Story = {
    parameters: {
        // The host composer's textarea carries `role="combobox"` (axe `aria-allowed-role`): it predates this story and belongs to the host
        // composer, not the header this story shows.
        a11y: { test: "todo" },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Refactor the billing worker" } as Parameters<typeof thread>[0]),
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByRole("button", { name: "Link pull request" }, STATE_WAIT)).not.toHaveLength(0);
        await lunoraIdle();
    },
};

const FILE_QUOTE_PROMPT = ["> `src/lib/a.ts`, lines 12-13, as viewed at 14:32:", "> const total = 1;", "> const rows = 2;", "", "why two rows?"].join("\n");

/** Selects the text of `element` the way a drag does, and lets the selection menu see it. */
const selectText = (element: Element) => {
    globalThis.getSelection()?.selectAllChildren(element);
    document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
};

/**
 * A prompt in a chat on a paired computer that quotes lines of a file: its whole row is kept out of analytics capture, it is not offered
 * for pinning, and a selection in it is not either. A prompt that does not quote a file is as before.
 */
export const HostThreadFileQuote: Story = {
    parameters: {
        // The host composer's textarea carries `role="combobox"` (axe `aria-allowed-role`): it predates this story, as in `HostThreadHeader` (#548).
        a11y: { test: "todo" },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        messages: [
                            userMessage("Why is the build slow?", 0),
                            assistantMessage("The cache is cold on every run.", 1),
                            userMessage(FILE_QUOTE_PROMPT, 2),
                            assistantMessage("Two rows come from the join.", 3),
                        ],
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Refactor the billing worker" } as Parameters<typeof thread>[0]),
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        const quotedText = await canvas.findByText(/const total = 1;/u, undefined, STATE_WAIT);
        const plainText = await canvas.findByText("Why is the build slow?", undefined, STATE_WAIT);
        const quoted = quotedText.closest("[data-message-id]");
        const plain = plainText.closest("[data-message-id]");

        if (quoted === null || plain === null) {
            throw new Error("a prompt is not in a message row");
        }

        await expect(quoted).toHaveClass("ph-no-capture");
        await expect(quoted).toHaveAttribute("data-file-quote");
        await expect(plain).not.toHaveClass("ph-no-capture");
        await expect(plain).not.toHaveAttribute("data-file-quote");

        // The row's own menu: Pin is offered for the plain prompt, not for the one that quotes a file.
        await openMessageMenu(plain as HTMLElement);
        await expect(within(document.body).getByRole("menuitem", { name: "Pin message" })).toBeVisible();
        await userEvent.keyboard("{Escape}");
        await openMessageMenu(quoted as HTMLElement);
        await expect(within(document.body).queryByRole("menuitem", { name: "Pin message" })).not.toBeInTheDocument();
        await userEvent.keyboard("{Escape}");

        // The selection menu: Quote and Copy for both, Pin only for the plain one.
        const menu = within(document.body);

        selectText(plain);
        await expect(await menu.findByRole("button", { name: "Pin" })).toBeVisible();
        selectText(quoted);
        await menu.findByRole("button", { name: "Quote in reply" });
        await waitFor(async () => await expect(menu.queryByRole("button", { name: "Pin" })).toBeNull());
    },
};

const PROJECT_Q1 = { _creationTime: ago(20 * DAY), _id: "project_q1", createdAt: ago(20 * DAY), title: "Q1 Launch", updatedAt: ago(DAY), userId: "user-pro" };

/** A chat on a paired computer: the composer names the computer, the folder and the coding agent in a row under the message box. */
export const HostThreadComposer: Story = {
    parameters: {
        // The host composer's textarea carries `role="combobox"` (axe `aria-allowed-role`): it predates this story, as in `HostThreadHeader`.
        // Axe checks the context row alone.
        a11y: { context: { include: ['[aria-label="Context"]'] } },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Refactor the billing worker" } as Parameters<typeof thread>[0]),
                    }),
                    lunora(api.acp.functions.getHostSession, {
                        _id: "acp_session_1",
                        agentKey: "claude-code",
                        agentLabel: "Claude Code",
                        createdAt: ago(HOUR),
                        deviceId: "device_nova",
                        agentState: {
                            configOptions: [
                                {
                                    category: "model",
                                    choices: [
                                        { name: "Sonnet", value: "sonnet" },
                                        { name: "Opus", value: "opus" },
                                    ],
                                    currentValue: "sonnet",
                                    id: "model",
                                    name: "Model",
                                },
                            ],
                            usage: { size: 200_000, used: 48_000 },
                        },
                        folderLabel: "~/Projects/billing",
                        status: "idle",
                        threadId: THREAD_IDS.main,
                    } as never),
                    lunora(api.devices.functions.listDevices, [
                        {
                            _id: "device_nova",
                            appVersion: "1.14.2",
                            createdAt: ago(60 * DAY),
                            lastSeenAt: ago(MINUTE),
                            name: "nova",
                            platform: "linux",
                            toolNames: ["read_file", "write_file", "run_command"],
                            updateRequired: false,
                        },
                    ] as never),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        const context = await canvas.findByRole("group", { name: "Context" }, STATE_WAIT);

        await waitFor(() => expect(context).toHaveTextContent("nova"), STATE_WAIT);
        await expect(context).toHaveTextContent("~/Projects/billing");
        await expect(context).toHaveTextContent("Claude Code");
        await lunoraIdle();
    },
};

/** A chat with a coding agent on a paired computer: `messages` are what was said in it. */
const hostChat = (messages: ChatMessage[], live?: Parameters<typeof chatFixtures>[0]): NonNullable<Story["parameters"]> => {
    return {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        ...live,
                        messages,
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Refactor the billing worker" } as Parameters<typeof thread>[0]),
                    }),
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
                    lunora(api.acp.functions.getThreadCapabilities, null),
                    lunora(api.acp.questions.getHostQuestions, []),
                    lunora(api.acp.handoff.getHandoffWork, null),
                    lunora(api.chat.composite.getResumableThreadIds, { complete: true, threadIds: [] }),
                    lunora(api.chat.sharing.listThreadsSharedWithMe, { continueCursor: null, isDone: true, page: [] }),
                ),
            },
        },
    };
};

/** A review sent to a coding agent, with what changed since under it and the replies that followed: how it sits between the messages. */
export const HostThreadReview: Story = {
    parameters: {
        // The host composer's textarea carries `role="combobox"` (axe `aria-allowed-role`): it predates this story, as in `HostThreadHeader`.
        // Axe checks what this story adds.
        a11y: { context: { include: ['[aria-label="Changes since this review"]'] } },
        ...hostChat([
            ...REVIEWED_WORK,
            REVIEW,
            ROUNDS_ONCE,
            userMessage("Add a test for that.", 2),
            ADDS_TESTS,
            userMessage("Refund lines should lower the total.", 3),
            HANDLES_REFUNDS,
        ]),
    },
    play: async ({ canvas }) => {
        const followUp = await canvas.findByRole("group", { name: "Changes since this review" }, STATE_WAIT);

        await expect(within(followUp).getByText("Changed after the review")).toBeInTheDocument();

        // The prompts' minimap stands beside the messages: they are no wider for it than their column, which the message box fills.
        const list = followUp.closest(".message-list");
        const column = followUp.closest(".assistant-message");

        await expect(list?.getBoundingClientRect().width).toBeLessThanOrEqual(column?.getBoundingClientRect().width ?? 0);
        await lunoraIdle();
        followUp.scrollIntoView({ block: "center" });
    },
};

/** Under each reply that changed a file: whether a check ran after the change, and how it ended. */
export const HostThreadChecks: Story = {
    parameters: {
        // As in `HostThreadReview`: axe checks what this story is about.
        a11y: { context: { include: [".message-list"] } },
        ...hostChat([
            userMessage("Round the total once.", 1),
            CHECK_PASSED,
            userMessage("Cover the refund lines.", 2),
            CHECK_FAILED,
            userMessage("Name the helper better.", 3),
            CHECK_NOT_RUN,
        ]),
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Check failed after the last file change:", { exact: false }, STATE_WAIT)).toBeInTheDocument();
        await expect(canvas.getByText("pnpm lint, pnpm test")).toBeInTheDocument();
        await expect(canvas.getByText("No check seen after the last file change.")).toBeInTheDocument();
    },
};

const finished = (id: string, title: string, toolKind = "read") => {
    return { id, status: "completed" as const, title, toolKind };
};

/** A turn that has made many calls: the newest two stand, the ones before fold into a row. */
const hostRunning = (earlierFailed: boolean): NonNullable<Story["parameters"]> => {
    return {
        // The host composer's textarea carries `role="combobox"` (axe `aria-allowed-role`), as in `HostThreadHeader`. Axe checks the messages.
        a11y: { context: { include: [".message-list"] } },
        ...hostChat([userMessage("Round invoices once, at the end, and check every currency.", 0)], {
            activeStream: { hostState: "running" },
            streamBody: () =>
                ({
                    hostActivity: {
                        tools: [
                            finished("s1", "Read src/billing/invoice.ts"),
                            finished("s2", "Read src/billing/currency.ts"),
                            finished("s3", "Read src/billing/rounding.ts"),
                            finished("s4", "Search roundToCents", "search"),
                            {
                                ...finished("s5", "pnpm test billing", "execute"),
                                exit: { code: earlierFailed ? 1 : 0 },
                                output: earlierFailed ? "FAIL src/billing/invoice.test.ts" : "Tests 12 passed",
                                status: earlierFailed ? ("failed" as const) : ("completed" as const),
                            },
                            finished("s6", "Read src/billing/invoice.test.ts"),
                            finished("s7", "Edit src/billing/rounding.ts", "edit"),
                            finished("s8", "Read docs/billing.md"),
                            finished("s9", "Edit src/billing/invoice.ts", "edit"),
                            { id: "s10", status: "in_progress" as const, title: "pnpm test billing", toolKind: "execute" },
                        ],
                    },
                    reasoning: "",
                    status: "streaming",
                    text: "",
                }) as never,
        }),
    };
};

export const HostThreadStepsRunning: Story = {
    parameters: hostRunning(false),
    play: async ({ canvas }) => {
        const fold = await canvas.findByRole("button", { name: "8 earlier steps" }, STATE_WAIT);

        await expect(fold).toHaveAttribute("aria-expanded", "false");
        await expect(canvas.queryByText("Read docs/billing.md")).not.toBeInTheDocument();
        await expect(canvas.getByText("Edit src/billing/invoice.ts")).toBeInTheDocument();
    },
};

/** A failed call does not fold away with the finished ones. */
export const HostThreadStepsRunningFailed: Story = {
    parameters: hostRunning(true),
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "7 earlier steps" }, STATE_WAIT)).toBeInTheDocument();
        await expect(canvas.getByRole("region", { name: "Output of pnpm test billing" })).toHaveTextContent("FAIL");
    },
};

export const HostThreadStepsRunningPhone: Story = {
    ...PHONE,
    parameters: hostRunning(true),
    play: async ({ canvas }) => {
        await expectInPage(await canvas.findByRole("button", { name: "7 earlier steps" }, STATE_WAIT));
    },
};

const stepsChat = (): NonNullable<Story["parameters"]> => {
    return {
        a11y: { context: { include: [".message-list"] } },
        ...hostChat([
            userMessage("Round invoices once, at the end, and check every currency.", 1),
            STEPS_DONE,
            userMessage("Cover the refund lines.", 2),
            STEPS_ONE_FAILED,
            userMessage("Tidy the helper.", 3),
            STEPS_STOPPED,
        ]),
    };
};

/** Above each finished reply of a coding agent: how many steps and how long, closed. */
export const HostThreadSteps: Story = {
    parameters: stepsChat(),
    play: async ({ canvas }) => {
        const line = await canvas.findByRole("button", { name: "12 steps · 1 min 13 sec" }, STATE_WAIT);

        await expect(line).toHaveAttribute("aria-expanded", "false");
        await expect(canvas.getByRole("button", { name: "1 step · 8 sec" })).toBeInTheDocument();
    },
};

export const HostThreadStepsOpen: Story = {
    parameters: stepsChat(),
    play: async ({ canvas }) => {
        for (const name of ["12 steps · 1 min 13 sec", "6 steps · 41 sec"]) {
            await userEvent.click(await canvas.findByRole("button", { name }, STATE_WAIT));
        }

        await expect(await canvas.findByText("6 files read, 4 commands run, 2 edits")).toBeInTheDocument();
        await expect(await canvas.findByText("3 files read, 2 commands run, 1 other step, 1 failed")).toBeInTheDocument();
    },
};

export const HostThreadStepsPhone: Story = {
    ...PHONE,
    parameters: stepsChat(),
    play: HostThreadStepsOpen.play,
};

/** Somebody the chat is shared with: the backend sends them no counts, so there is no line. */
export const HostThreadStepsSharedReader: Story = {
    parameters: {
        a11y: { context: { include: [".message-list"] } },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        messages: [userMessage("Round invoices once, at the end.", 1), { ...STEPS_DONE, hostSteps: undefined }],
                        permission: "read",
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Refactor the billing worker" } as Parameters<typeof thread>[0]),
                    }),
                    lunora(api.acp.functions.getHostSession, null),
                    lunora(api.acp.functions.getThreadCapabilities, null),
                    lunora(api.acp.handoff.getHandoffWork, null),
                    lunora(api.chat.composite.getResumableThreadIds, { complete: true, threadIds: [] }),
                    lunora(api.chat.sharing.listThreadsSharedWithMe, { continueCursor: null, isDone: true, page: [] }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/Totals are rounded once/u, {}, STATE_WAIT)).toBeInTheDocument();
        await expect(canvas.queryByRole("button", { name: /steps? ·/u })).not.toBeInTheDocument();
    },
};

/**
 * The files each reply of a coding agent changed: in the first the diff was too large to keep, in the second one file's comment is being
 * written.
 */
export const HostThreadFilesChanged: Story = {
    parameters: {
        // As in `HostThreadReview`: axe checks what this story is about.
        a11y: { context: { include: ['[aria-label="Files changed by this turn"]'] } },
        ...hostChat([
            userMessage("Regenerate the billing client.", 2),
            NO_DIFF_KEPT,
            userMessage("Let the reconciliation resume after a timeout.", 3),
            SEVERAL_FILES,
        ]),
    },
    play: async ({ canvas }) => {
        await canvas.findAllByRole("group", { name: "Files changed by this turn" }, STATE_WAIT);

        await userEvent.click(await canvas.findByRole("button", { name: "Comment on src/billing/saved-cursor.ts" }, STATE_WAIT));
        await userEvent.type(
            canvas.getByRole("textbox", { name: "Comment on the whole file src/billing/saved-cursor.ts" }),
            "Delete the key once a run is done.",
        );
        await lunoraIdle();
        canvas.getByRole("button", { name: "Add comment" }).scrollIntoView({ block: "center" });
    },
};

/** A coding-agent chat on a paired computer, as the session read answers it; `worktree` is what the backend says about the thread's own worktree. */
const hostThreadWithWorktree = (worktree: HostWorktreeInfo): Story["parameters"] => {
    return {
        // The host composer's textarea carries `role="combobox"` (axe `aria-allowed-role`): it predates these stories, as in `HostThreadHeader`.
        // Axe checks the worktree chip and its popup alone.
        a11y: { context: { include: ['[aria-label^="Worktree"]', '[role="dialog"]'] } },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        thread: thread({ _id: THREAD_IDS.main, runner: "host", title: "Refactor the billing worker" } as Parameters<typeof thread>[0]),
                    }),
                    lunora(api.acp.functions.getHostSession, {
                        _id: "acp_session_1",
                        agentKey: "claude-code",
                        agentLabel: "Claude Code",
                        createdAt: ago(HOUR),
                        deviceId: "device_nova",
                        folderLabel: "~/Projects/billing",
                        status: "idle",
                        threadId: THREAD_IDS.main,
                        worktree,
                    } as never),
                ),
            },
        },
    };
};

/** The popup fades in: axe and the assertions read it settled, not mid-fade. */
const openWorktreePopup = async (canvas: Parameters<NonNullable<Story["play"]>>[0]["canvas"], name: RegExp): Promise<HTMLElement> => {
    const chip = await canvas.findByRole("button", { name }, STATE_WAIT);

    await userEvent.click(chip);

    const popup = await within(document.body).findByRole("dialog", undefined, STATE_WAIT);

    await animationsEnded(popup);

    return popup;
};

/** A chat that runs in a worktree of its own: the header names the branch, and the popup says what that means. */
export const HostThreadWorktree: Story = {
    parameters: hostThreadWithWorktree({ branch: "neore/0a1b2c3d", state: "active" }),
    play: async ({ canvas }) => {
        const popup = await openWorktreePopup(canvas, /^Worktree: neore\/0a1b2c3d$/u);

        await expect(within(popup).getByText("This chat works in its own worktree")).toBeVisible();
        await expect(within(popup).getByText("neore/0a1b2c3d")).toBeVisible();
        await lunoraIdle();
    },
};

/** A worktree that could not be made: the chip says so and the popup gives the fixed reason in words, with where to turn the folder's switch on. */
export const HostThreadWorktreeOff: Story = {
    parameters: hostThreadWithWorktree({ reason: "worktrees are off for that folder", state: "failed" }),
    play: async ({ canvas }) => {
        const popup = await openWorktreePopup(canvas, /^Worktree: No worktree$/u);

        await expect(within(popup).getByText("Worktrees are off for that folder.")).toBeVisible();
        await expect(within(popup).getByText(/Turn on Worktrees for this folder under Folder features/u)).toBeVisible();
        await lunoraIdle();
    },
};

/** A chat filed in a project: a quiet chip under the composer names it. */
export const ThreadInProject: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ thread: thread({ _id: THREAD_IDS.main, projectId: "project_q1" } as Parameters<typeof thread>[0]) }),
                    lunora(api.projects.functions.getProject, { ...PROJECT_Q1, userId: "user_pro" } as never),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        // The sidebar names the project too, so the chip is read inside the composer's context group.
        const context = await canvas.findByRole("group", { name: "Context" }, STATE_WAIT);

        await expect(await within(context).findByText("Q1 Launch", undefined, STATE_WAIT)).toBeVisible();
        await settle(canvas);
    },
};

/** The command palette open: filters, the groups with their shortcuts and the footer legend. */
export const CommandPaletteOpen: Story = {
    // The thread rows hold archive and delete buttons inside their option (axe `nested-interactive`): a palette row problem that predates this
    // story, kept out of this change. The story still checks everything else the palette renders.
    parameters: { a11y: { test: "todo" } },
    // The palette and the shortcuts sheet live in stores: left open they would cover the next story.
    beforeEach: () => () => {
        useCommandDialogStore.getState().close();
        useThreadListUIStore.getState().setShowKeyboardHelp(false);
    },
    play: async ({ canvas }) => {
        await settle(canvas);
        useCommandDialogStore.getState().openCommandPalette();

        const dialog = within(document.body);
        const input = await dialog.findByPlaceholderText("Search chats, navigate, or perform actions...", undefined, PAGE_WAIT);

        await waitFor(() => expect(input).toBeVisible());
        // The footer legend: move, open, the `#` state filter and close.
        await expect(await dialog.findByText("Navigate", undefined, PAGE_WAIT)).toBeVisible();
        await expect(dialog.getByText("Open")).toBeVisible();
        await expect(dialog.getByText("Filter")).toBeVisible();
        await expect(dialog.getByText("Esc")).toBeVisible();

        // "Keyboard shortcuts" is an entry of the palette, and it opens the sheet.
        await userEvent.click(dialog.getByRole("option", { name: /Keyboard shortcuts/ }));
        const sheet = await dialog.findByRole("dialog", { name: /Keyboard shortcuts/ }, PAGE_WAIT);

        await waitFor(() => expect(sheet).toBeVisible());
    },
};

/** A fresh chat, before the first message. */
export const NewChat: Story = {
    play: async ({ canvas }) => {
        await settle(canvas);
    },
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/", route: ChatIndexRoute },
        ],
        url: "/chat",
    },
};

const pickMode = async (canvas: Parameters<NonNullable<Story["play"]>>[0]["canvas"], mode: string) => {
    await settle(canvas);
    await userEvent.click(await pressable(canvas, mode));
    await expect(await canvas.findByRole("button", { name: mode }, STATE_WAIT)).toHaveAttribute("aria-pressed", "true");
};

/** A picked mode takes a model of its own with it: both go back, or the next story starts in that mode. */
const resetNewChatMode = () => {
    const { newThreadMode, selectedModel, userChangedModel } = useModelStore.getState();

    return () => useModelStore.setState({ newThreadMode, selectedModel, userChangedModel });
};

/** A picture to make: the frame beside the text has its shape, and is where one to start from is added. */
export const NewChatImage: Story = {
    args: NewChat.args,
    beforeEach: resetNewChatMode,
    parameters: NewChat.parameters,
    play: async ({ canvas }) => {
        await pickMode(canvas, "Image");
        await expect(await canvas.findByRole("combobox", { name: "Aspect ratio" }, STATE_WAIT)).toBeVisible();
        await expect(await canvas.findByRole("combobox", { name: "Number of images" }, STATE_WAIT)).toHaveTextContent("1 image");
        // The frame is the attachment control: there is no second one.
        await expect(canvas.getAllByRole("button", { name: "Add attachment" })).toHaveLength(1);
    },
};

/** A voice to read the text: the frame names it, and changes it. */
export const NewChatAudio: Story = {
    args: NewChat.args,
    beforeEach: resetNewChatMode,
    parameters: NewChat.parameters,
    play: async ({ canvas }) => {
        await pickMode(canvas, "Audio");
        await expect(await canvas.findByRole("combobox", { name: "Voice" }, STATE_WAIT)).toHaveTextContent("Alloy");
    },
};

/** A fresh chat with a project picked: the choice sits under the box, in the context row. */
export const NewChatInProject: Story = {
    args: NewChat.args,
    beforeEach: () => () => useModelStore.getState().setPendingSettings(undefined),
    parameters: {
        // With a project listed, the sidebar's project header (a draggable `role="button"` that holds its own buttons) trips axe
        // `nested-interactive`: the sidebar's, tracked as #547. Axe checks the composer's own row.
        a11y: { context: { include: ["button[aria-pressed]"] } },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    lunora(api.projects.functions.listProjects, () => pageOf([PROJECT_Q1]) as never),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        // Picked once the page has set up its new chat: the page's own setup would otherwise clear a pick made before it.
        await settle(canvas);
        useModelStore.getState().setPendingSettings({ projectId: PROJECT_Q1._id } as never);
        await expect(await canvas.findByRole("button", { name: "File in Q1 Launch", pressed: true }, STATE_WAIT)).toBeVisible();
    },
};

/** One paired computer that is online and offers a coding agent in a folder, and one that is offline. */
/** Computed when MSW answers, so the online one's heartbeat is fresh whenever the menu is opened (the clock keeps moving). */
const pairedComputers = () =>
    [
        {
            _id: "device_studio",
            acpOffers: [{ agentKey: "claude-code", agentLabel: "Claude Code", folderId: "folder_neore", folderLabel: "~/Projects/neore" }],
            createdAt: ago(60 * DAY),
            lastSeenAt: Date.now() - 10_000,
            name: "Studio Mac",
            platform: "darwin",
            toolNames: ["read_file"],
            updateRequired: false,
        },
        {
            _id: "device_old",
            acpOffers: [{ agentKey: "codex", agentLabel: "Codex", folderId: "folder_old", folderLabel: "~/old" }],
            createdAt: ago(90 * DAY),
            lastSeenAt: ago(3 * DAY),
            name: "Old laptop",
            platform: "linux",
            toolNames: ["read_file"],
            updateRequired: false,
        },
    ] as never;

const newChatContextHandlers = (devices: () => unknown) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(
            ...userFixtures(),
            ...shellFixtures(),
            ...chatFixtures(),
            ...tasksFixtures(),
            lunora(api.projects.functions.listProjects, () => pageOf([PROJECT_Q1]) as never),
            lunora(api.devices.functions.listDevices, (() => devices()) as never),
            lunora(api.projects.functions.listProjectRepos, [
                { defaultBranch: "main", id: "repo_1", isDefault: true, revision: 1, url: "https://github.com/acme/storefront" },
            ]),
            lunora(api.projects.functions.getProject, { ...PROJECT_Q1, userId: "user_pro" } as never),
            lunora(api.projects.functions.findRepoProject, null as never),
        ),
    };
};

// Axe checks the composer's own row: the sidebar's project header trips `nested-interactive` (#547) once a project is listed.
/** Opens the More menu, which holds what a new chat can be started as, and hands back its content. */
const openMore = async (canvas: Parameters<NonNullable<Story["play"]>>[0]["canvas"]) => {
    await userEvent.click(await pressable(canvas, "More options"));

    const dialog = await within(document.body).findByRole("dialog", { name: "More options" }, STATE_WAIT);

    await animationsEnded(dialog);

    return within(dialog);
};

const NEW_CHAT_CONTEXT_A11Y = { context: { include: ['[aria-label="Context"]'] } } as const;

/** A fresh chat: the More menu has where it runs (Cloud), and "Add to task". */
export const NewChatContextRow: Story = {
    args: NewChat.args,
    parameters: { a11y: NEW_CHAT_CONTEXT_A11Y, msw: { handlers: newChatContextHandlers(pairedComputers) } },
    play: async ({ canvas }) => {
        await settle(canvas);

        const more = await openMore(canvas);

        await expect(await more.findByRole("button", { name: "Where it runs: Cloud" }, STATE_WAIT)).toBeVisible();
        await expect(await more.findByRole("button", { name: "Add to task" }, STATE_WAIT)).toBeVisible();
    },
};

const SEVERAL_AGENTS = [
    { agentKey: "claude-code", agentLabel: "Claude Code", threadId: THREAD_IDS.recent },
    { agentKey: "codex", agentLabel: "Codex", threadId: THREAD_IDS.older },
    { agentKey: "gemini", agentLabel: "Gemini CLI", threadId: THREAD_IDS.project },
];
const agentOf = (args: unknown) => SEVERAL_AGENTS.find(({ threadId }) => threadId === (args as { threadId?: string }).threadId) ?? SEVERAL_AGENTS[0]!;
const agentThread = (args: unknown) => {
    const { agentLabel, threadId } = agentOf(args);

    return ownedBy(thread({ _id: threadId, runner: "host", title: `${agentLabel} · web-app` } as Parameters<typeof thread>[0]));
};
const agentMessages = (args: unknown) =>
    pageOf(
        [userMessage("Fix the flaky checkout test", 1), assistantMessage(`${agentOf(args).agentLabel} looks at the test.`, 2)].map((message) =>
            ownedBy(message),
        ),
    );

/** One message sent to three coding agents from the new chat: their chats stand side by side, in the order they were chosen. A phone opens the first one. */
export const NewChatToSeveralAgents: Story = {
    args: { ...NewChat.args, beside: [{ path: "chat/$threadId", route: ThreadRoute }] },
    beforeEach: () => {
        const { splitViewEnabled } = useUIStateStore.getState().preferences;

        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });
        useSplitLayoutStore.setState({ layout: initialSplitLayout() });

        return () => {
            useUIStateStore.getState().setUserPreferences({ splitViewEnabled });
            useSplitLayoutStore.setState({ layout: initialSplitLayout() });
            useFanOutStore.setState({ attempt: undefined, pick: undefined });
        };
    },
    parameters: {
        // As in `HostThreadHeader`: the coding agent's own message box.
        a11y: { test: "todo" },
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ threads: SEVERAL_AGENTS.map((agent) => agentThread(agent)) }),
                    lunora(api.acp.fan_out.startHostChat, (args) => {
                        return { started: true, threadId: SEVERAL_AGENTS.find(({ agentKey }) => agentKey === args.agentKey)?.threadId };
                    }),
                    lunora(api.acp.fan_out.listAgentModels, []),
                    lunora(api.acp.functions.getHostSession, ((args: { threadId: string }) => {
                        const { agentKey, agentLabel, threadId } = agentOf(args);

                        return {
                            _id: `session_${agentKey}`,
                            agentKey,
                            agentLabel,
                            createdAt: ago(MINUTE),
                            deviceId: "device_studio",
                            folderId: "folder_web",
                            folderLabel: "web-app",
                            status: "idle",
                            threadId,
                            worktree: { branch: `neore/${agentKey}`, state: "active" },
                        };
                    }) as never),
                    lunora(api.acp.functions.getThreadCapabilities, null),
                    lunora(api.acp.handoff.getHandoffWork, null),
                    lunora(api.chat.composite.getResumableThreadIds, { complete: true, threadIds: [] }),
                    lunora(api.chat.composite.getThreadPaneState, ((args: unknown) => {
                        return { childThreads: [], goal: null, relationship: null, title: agentThread(args).title };
                    }) as never),
                    lunora(api.chat.composite.getThreadWithData, ((args: unknown) => {
                        return { messages: agentMessages(args), permission: "admin", suggestions: { suggestions: [] }, thread: agentThread(args) };
                    }) as never),
                    lunora(api.chat.functions.getThread, ((args: unknown) => agentThread(args)) as never),
                    lunora(api.chat.functions.getThreadUIMessages, ((args: unknown) => agentMessages(args)) as never),
                    lunora(api.chat.sharing.listThreadsSharedWithMe, { continueCursor: null, isDone: true, page: [] }),
                    lunora(api.devices.functions.listDevices, (() => pairedComputers()) as never),
                ),
            },
        },
    },
    play: async ({ canvas, canvasElement }) => {
        await settle(canvas);
        useFanOutStore.setState({
            pick: {
                account: currentAccount(),
                agents: SEVERAL_AGENTS.map(({ agentKey, agentLabel }) => {
                    return { agentKey, agentLabel };
                }),
                deviceId: "device_studio",
                deviceName: "Studio Mac",
                folderId: "folder_web",
                folderLabel: "web-app",
            },
        });
        await canvas.findByRole("group", { name: "Agents this message goes to" }, STATE_WAIT);
        await userEvent.type(await canvas.findByRole("textbox", { name: "Message" }), "Fix the flaky checkout test");
        await userEvent.click(await pressable(canvas, "Send message"));

        if (!isDesktopNow()) {
            await waitFor(() => expect(canvas.getByText("Claude Code looks at the test.")).toBeVisible(), STATE_WAIT);

            return;
        }

        const panes = () => [...canvasElement.querySelectorAll<HTMLElement>("[data-pane-thread-id]")];

        for (const { agentLabel } of SEVERAL_AGENTS) {
            await waitFor(() => expect(canvas.getByText(`${agentLabel} looks at the test.`)).toBeVisible(), STATE_WAIT);
        }

        await expect(panes().map((pane) => pane.dataset.paneThreadId)).toStrictEqual(SEVERAL_AGENTS.map(({ threadId }) => threadId));
        await expect(panes().every((pane) => within(pane).getAllByRole("tab").length === 1)).toBe(true);
        await expect(panes().map((pane) => Object.hasOwn(pane.dataset, "focused"))).toStrictEqual([true, false, false]);
        await lunoraIdle();
    },
};

/** The where-it-runs menu: Cloud is checked, an online computer offers its agent, an offline one is left out. */
export const NewChatRunsOnMenuOpen: Story = {
    args: NewChat.args,
    parameters: { a11y: { context: { include: ['[data-slot="dropdown-menu-content"]'] } }, msw: { handlers: newChatContextHandlers(pairedComputers) } },
    play: async ({ canvas }) => {
        await settle(canvas);
        await userEvent.click(await pressable(await openMore(canvas), "Where it runs: Cloud"));

        const popup = await within(document.body).findByRole("menu", {}, STATE_WAIT);
        const menu = within(popup);

        // The menu fades in with a CSS animation: its items are visible once it has ended, which a loaded runner can hold back.
        await animationsEnded(popup);
        await expect(await menu.findByRole("menuitemcheckbox", { name: "Cloud" })).toBeChecked();
        await expect(await menu.findByRole("menuitem", { name: "Start Claude Code in ~/Projects/neore" })).toBeVisible();
        await expect(menu.queryByText("Old laptop")).toBeNull();
    },
};

/** No computer paired: the menu says so and Cloud stays the only choice. */
export const NewChatRunsOnNoComputer: Story = {
    args: NewChat.args,
    parameters: { a11y: { context: { include: ['[data-slot="dropdown-menu-content"]'] } }, msw: { handlers: newChatContextHandlers(() => []) } },
    play: async ({ canvas }) => {
        await settle(canvas);
        await userEvent.click(await pressable(await openMore(canvas), "Where it runs: Cloud"));

        const popup = await within(document.body).findByRole("menu", {}, STATE_WAIT);
        const message = await within(popup).findByText(/No paired computer is online/, { selector: "p" }, STATE_WAIT);

        // The menu fades in with a CSS animation: the message is visible once it has ended, which a loaded runner can hold back.
        await animationsEnded(popup);
        await expect(message).toBeVisible();
    },
};

/** "Add to task": the task form opens with the draft as its instructions and the chosen project, and the draft stays in the editor. */
export const NewChatAddToTask: Story = {
    args: NewChat.args,
    beforeEach: () => () => {
        useDraftTaskStore.getState().reset();
        useModelStore.getState().setPendingSettings(undefined);
        useChatUIStore.getState().setComposerText("");
    },
    parameters: { a11y: { context: { include: ['[role="dialog"]'] } }, msw: { handlers: newChatContextHandlers(pairedComputers) } },
    play: async ({ canvas }) => {
        await settle(canvas);
        useModelStore.getState().setPendingSettings({ projectId: PROJECT_Q1._id } as never);
        useChatUIStore.getState().setComposerText("Draft the Q1 launch checklist");
        await userEvent.click(await pressable(await openMore(canvas), "Add to task"));

        // The form opens once the board has been read, in a dialog of its own: look it up after that, not the loading one.
        await lunoraAnswered(api.tasks.functions.getTaskBoard);

        const dialog = within(document.body);

        await expect(await dialog.findByLabelText("Instructions", {}, STATE_WAIT)).toHaveValue("Draft the Q1 launch checklist");
        // The project shows as picked in the form.
        await expect(await within(await dialog.findByRole("dialog", {}, STATE_WAIT)).findByText("Q1 Launch", {}, STATE_WAIT)).toBeVisible();
        // The draft stays in the composer: the editor behind the form still shows it.
        await expect(canvas.getByRole("textbox", { name: "Message", hidden: true })).toHaveTextContent("Draft the Q1 launch checklist");
        await expect(useChatUIStore.getState().composerText).toBe("Draft the Q1 launch checklist");
    },
};

/** A suggestion category opened under the centred composer: the list drops below the chips, over the page, and a pick fills the editor. */
export const NewChatSuggestionsOpen: Story = {
    args: NewChat.args,
    play: async ({ canvas }) => {
        await settle(canvas);
        await canvas.findByRole("tab", { name: "Ideas" }, PAGE_WAIT);
        // Both places are in the page; the layout's classes show one (under the box at desktop width, above it on a phone).
        const lists = [...document.querySelectorAll("[role=tablist]")].filter((list) => list.textContent?.includes("Ideas"));

        await expect(lists).toHaveLength(2);
        await expect(lists.filter((list) => list.getClientRects().length > 0)).toHaveLength(1);
        await userEvent.click(await canvas.findByRole("tab", { name: "Ideas" }, PAGE_WAIT));
        // One open category for both placements: crossing the breakpoint shows the other one as it was.
        await waitFor(() => expect(lists.map((list) => list.querySelector("[aria-selected='true']")?.textContent)).toEqual(["Ideas", "Ideas"]));

        const pick = await canvas.findByRole("button", { name: "Brainstorm creative marketing strategies for a new product" }, PAGE_WAIT);

        await waitFor(() => expect(pick).toBeVisible());
        await expect(pick.getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
        await userEvent.click(pick);
        await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).toHaveTextContent("Brainstorm creative marketing strategies"));
    },
};

export const Guest: Story = {
    parameters: { persona: "guest" },
    play: async ({ canvas }) => {
        await settle(canvas);
    },
};

export const FreeUser: Story = {
    play: async ({ canvas }) => {
        await settle(canvas);
    },
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures({ tier: "free" }), ...chatFixtures()) } },
        persona: "free",
    },
};

const LONG_PROMPT = "What is the rollback plan if the billing migration fails halfway?";
const LONG_REPLY = Array.from(
    { length: 4 },
    (_, line) => `Paragraph ${String(line + 1)}. ${"Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(6)}`,
).join("\n\n");

/** Fourteen exchanges, then the person's last question, then three long replies: the question sits far above the bottom. */
const LONG_THREAD: ChatMessage[] = [
    ...Array.from({ length: 14 }, (_, index) => [
        userMessage(`Earlier question ${String(index + 1)}`, index * 2),
        assistantMessage(LONG_REPLY, index * 2 + 1),
    ]).flat(),
    userMessage(LONG_PROMPT, 28),
    assistantMessage(LONG_REPLY, 29),
    assistantMessage(LONG_REPLY, 30),
    assistantMessage(LONG_REPLY, 31),
];

/** While the person reads further up, the message box is one line. A click opens it, and nothing they read moves either way. */
export const BoxFoldsWhileReading: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ messages: LONG_THREAD })) } },
    },
    play: async ({ canvas }) => {
        await settle(canvas);
        // A chat brings back its draft, another story's here, and a draft keeps the box open, as it should. It comes with a chunk of its
        // own, which `settle` does not wait for: emptied before that, the box would get it back and never fold.
        await waitFor(() => expect(useBoundDraftStore.getState().owners).toContain(THREAD_IDS.main), STATE_WAIT);
        useChatUIStore.setState({ attachedReferences: [], composerAttachments: [], composerText: "" });

        const scroller = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');

        if (!scroller) {
            throw new Error("The thread has no scroll viewport");
        }

        await waitFor(() => expect(scroller.scrollTop).toBeGreaterThan(0), STATE_WAIT);
        await expect(await canvas.findByRole("button", { name: "More options" }, STATE_WAIT)).toBeVisible();

        // Looked up each time: on a slow machine the box can still be mounted again after the first look.
        const foldedAway = () => canvas.getByRole("button", { name: "More options" }).closest("[inert]");

        // A turn of the wheel is many small steps, each an event and then the scroll. The first ones can still meet the chat putting
        // itself at its end. Folded away, the settings are out of reach: a query by role does not know `inert`, so it is asked for.
        await waitFor(() => {
            scroller.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -120 }));
            scroller.scrollTop -= 120;
            expect(foldedAway()).not.toBeNull();
        }, STATE_WAIT);
        // The last step's own scroll has landed.
        await new Promise((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
        });

        const { scrollHeight, scrollTop } = scroller;

        // Every frame while it opens, not only the end: the chat must not get shorter on the way.
        const heights = new Set<number>();
        let isWatching = true;
        const watch = () => {
            heights.add(scroller.scrollHeight);

            if (isWatching) {
                requestAnimationFrame(watch);
            }
        };

        watch();
        await userEvent.click(await canvas.findByRole("textbox", { name: "Message" }));
        await waitFor(() => expect(foldedAway()).toBeNull(), STATE_WAIT);
        await new Promise((resolve) => {
            setTimeout(resolve, 400);
        });
        isWatching = false;
        await expect([...heights]).toEqual([scrollHeight]);
        await expect(scroller.scrollTop).toBe(scrollTop);
    },
};

/**
 * A long run of replies after the person's last question. Scrolled up, the control beside scroll-to-bottom jumps back to that
 * question, and the `jumpToLastMessage` shortcut does the same from the keyboard.
 */
export const JumpToLastMessage: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ messages: LONG_THREAD })) } },
    },
    play: async ({ canvas }) => {
        await settle(canvas);

        const scroller = document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]');

        if (!scroller) {
            throw new Error("The thread has no scroll viewport");
        }

        const prompt = await canvas.findByText(LONG_PROMPT, undefined, PAGE_WAIT);
        const row = prompt.closest<HTMLElement>('[role="listitem"]');

        if (!row) {
            throw new Error("The prompt is not in a message row");
        }

        // The prompt's row is centred in the viewport (what the jump scrolls to), or not.
        const isCentred = (): boolean => {
            const box = scroller.getBoundingClientRect();
            const rect = row.getBoundingClientRect();
            const centre = rect.top + rect.height / 2;

            return centre >= box.top && centre <= box.bottom;
        };

        // The thread first scrolls itself to the bottom, a frame after its messages are ready (`thread-viewport.tsx`). Scrolling up
        // before that lands would be undone by it, and the control, shown only away from the bottom, would never appear. The
        // viewport starts at the top and nothing else moves it first.
        await waitFor(() => {
            expect(scroller.scrollTop).toBeGreaterThan(0);
        }, STATE_WAIT);

        // Scrolled up past the question, the way a long run of replies leaves it.
        scroller.scrollTop = 0;
        await waitFor(() => {
            expect(isCentred()).toBe(false);
        }, STATE_WAIT);

        await userEvent.click(await canvas.findByRole("button", { name: "Jump to my last message" }, STATE_WAIT));
        await waitFor(() => {
            expect(isCentred()).toBe(true);
        }, STATE_WAIT);

        // The jump starts unbound, so this story binds the chord a person would set in Settings (Ctrl here, where the platform modifier
        // is Ctrl). Back up again; the shortcut brings the question back. A real key sequence, not one synthetic keydown, so the keyup
        // and focus that a person's press also produces are exercised.
        useUIStateStore.getState().setKeyboardShortcuts({ jumpToLastMessage: "ctrl+shift+l" });
        scroller.scrollTop = 0;
        await waitFor(() => {
            expect(isCentred()).toBe(false);
        }, STATE_WAIT);

        await userEvent.keyboard("{Control>}{Shift>}l{/Shift}{/Control}");
        await waitFor(() => {
            expect(isCentred()).toBe(true);
        }, STATE_WAIT);
    },
};
