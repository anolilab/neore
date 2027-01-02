import { api } from "@neore/backend/api";
import { forgetUnlockProof, rememberUnlockProof } from "@neore/client-runtime";
import { SidebarProvider } from "@neore/ui/components/sidebar";
import type { Meta, StoryObj } from "@storybook/react-vite";
import type { ComponentProps } from "react";
import { useCallback, useState } from "react";
import { expect, fn, spyOn, userEvent, waitFor, within } from "storybook/test";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { chatDefaultOpen, chatSidebarNames, chatSidebarStyle } from "@/features/chat/shell-layout";
import useCanvasPanel from "@/features/chat/use-canvas-panel";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import type { ChatMessage } from "@/storybook/fixtures/chat";
import {
    assistantMessage,
    chatFixtures,
    CONVERSATION,
    pageOf,
    STREAM_ID,
    streamingBody,
    thread as makeThread,
    THREAD_IDS,
    THREADS,
    userMessage,
} from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { ownedBy, OWNER } from "@/storybook/fixtures/owner";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";
import { PHONE } from "@/storybook/play";

import ChatSplitView from "./chat-split-view";
import { clearComposerDrafts } from "./composer-drafts";
import { activeThreadIds, focusedThreadIdOf } from "./split-layout";
import { useSplitLayoutStore } from "./split-layout-store";

// Page data arrives after the route loads; under a loaded machine that can outlast the 1 s default of `find*`.
const PAGE_WAIT = { timeout: 5000 } as const;
// The state a story names (a stream's text) follows the first load and the polling.
const STATE_WAIT = { timeout: 15_000 } as const;

const DESKTOP_QUERY = "(min-width: 768px)";

/** The same query the split view asks, so a play can tell which layout it was given. */
const isWide = (): boolean => globalThis.matchMedia(DESKTOP_QUERY).matches;

/**
 * Seeds the saved layout the split view reads when it mounts, and starts every story with no parked drafts, an empty composer and
 * no side panel open (a document left open by one story would show in the next).
 */
const seed = (panes: (string | string[])[], focus = 0, active: number[] = []): void => {
    const layout = {
        focus,
        panes: panes.map((tabs, index) => {
            return { active: active[index] ?? 0, tabs: Array.isArray(tabs) ? tabs : [tabs] };
        }),
        sizes: {},
    };

    localStorage.setItem("chat-split-layout", JSON.stringify({ state: { layout }, version: 2 }));
    useSplitLayoutStore.setState({ layout, tabThreads: {}, titles: {} });
    clearComposerDrafts();
    useChatUIStore.getState().clearComposer();
    useChatUIStore.getState().closeCanvas();
};

const BY_ID: Record<string, (typeof THREADS)[keyof typeof THREADS]> = Object.fromEntries(Object.values(THREADS).map((thread) => [thread._id, thread]));

const reply = (text: string): ChatMessage[] => [userMessage(`Question about ${text}`, 0), assistantMessage(`Here is what I know about ${text}.`, 0)];

/** What each thread says. The shared chat fixtures answer every id with the same chat, which would make the panes identical. */
const MESSAGES: Record<string, ChatMessage[]> = {
    [THREAD_IDS.main]: CONVERSATION,
    [THREAD_IDS.older]: [...reply("Rust lifetimes"), userMessage("Now draft the announcement email.", 1)],
    [THREAD_IDS.pinned]: reply("the weekly update"),
    [THREAD_IDS.project]: reply("pricing copy"),
    [THREAD_IDS.recent]: reply("a flaky test"),
};

const ownedAll = (messages: ChatMessage[]): ChatMessage[] => messages.map((message) => ownedBy(message));

const DOCUMENT_ID = "doc-launch-notes";
/** A text document opened from the main chat: the side panel shows it only while that chat has focus. */
const LAUNCH_NOTES = {
    _creationTime: 1,
    _id: DOCUMENT_ID,
    content: "# Launch notes\n\nOnboarding, billing and docs go out together.",
    kind: "text",
    status: "idle",
    threadId: THREAD_IDS.main,
    title: "Launch notes",
    userId: OWNER,
    version: 1,
} as never;
/** Counts the saves the panel makes: opening a document must not save it. */
const documentUpdate = fn(() => LAUNCH_NOTES);

/** Per-thread answers on top of the shared chat fixtures; `streaming` names the one thread with a reply on its way. */
const perThread = (streaming?: string) => [
    lunora(api.chat.compaction.getCompactionStatus, { canCompact: false, contextTokens: 0 }),
    lunora(api.chat.functions.getThread, ({ threadId }) => ownedBy(BY_ID[threadId] ?? THREADS.main)),
    lunora(
        api.chat.composite.getThreadPaneState,
        ({ threadId }) => ({ childThreads: [], goal: null, relationship: null, title: (BY_ID[threadId] ?? THREADS.main).title }) as never,
    ),
    lunora(
        api.chat.composite.getThreadWithData,
        ({ threadId }) =>
            ({
                messages: pageOf(ownedAll(MESSAGES[threadId] ?? CONVERSATION)),
                permission: "admin",
                suggestions: { suggestions: [] },
                thread: ownedBy(BY_ID[threadId] ?? THREADS.main),
            }) as never,
    ),
    lunora(api.chat.functions.getThreadUIMessages, ({ threadId }) => pageOf(ownedAll(MESSAGES[threadId] ?? CONVERSATION)) as never),
    // The server says whether the signed-in author may save (`canEdit`); the story's author may, so the editor shows.
    lunora(api.agent.documents.getDocument, () => Object.assign(ownedBy(LAUNCH_NOTES), { canEdit: true })),
    lunora(api.agent.documents.updateDocument, documentUpdate),
    // The canvas header's pin toggle reads whether the document is pinned: it is not.
    lunora(api.chat.pins.functions.getDocumentPin, null),
    lunora(api.chat.streaming.getActiveStreamForThread, ({ threadId }) =>
        streaming !== undefined && threadId === streaming ? ({ streamId: STREAM_ID } as never) : null,
    ),
];

const handlers = (streaming?: string) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(
            ...userFixtures(),
            ...shellFixtures(),
            ...chatFixtures(),
            ...perThread(streaming),
            ...(streaming
                ? [
                      lunora(
                          api.chat.streaming.getStreamBody,
                          streamingBody("Subject: Meet the new Neore\n\nHi there,\n\nToday we are launching onboarding, billing and docs.", { hang: true }),
                      ),
                  ]
                : []),
        ),
    };
};

const WithPanelSlot = (args: ComponentProps<typeof ChatSplitView>) => {
    const [slot, setSlot] = useState<HTMLDivElement | null>(null);

    return (
        <div className="flex h-full">
            <div className="h-full min-w-0 flex-1">
                <ChatSplitView {...args} sidebarSlot={slot} />
            </div>
            <div aria-label="Chat details" data-sidebar-right-wrapper="" ref={setSlot} role="complementary" />
        </div>
    );
};

/**
 * The page's side panel for the focused pane, wired as the page wires it: the canvas or PDF of the focused chat, in a region to
 * the right. The page (`assistant.tsx`) is not exported, so the story takes the same hook and resolver; the rule under test
 * lives in `useCanvasPanel`.
 */
const WithCanvasPanel = (args: ComponentProps<typeof ChatSplitView>) => {
    const focusedThreadId = useSplitLayoutStore((s) => focusedThreadIdOf(s.layout));
    // What the page does with a PDF thumbnail: it belongs to the pane it sits in, and that pane takes focus.
    const resolveOpenThreadId = useCallback((opener: HTMLElement | undefined): string | undefined => {
        const paneThreadId = opener?.closest<HTMLElement>("[data-pane-thread-id]")?.dataset.paneThreadId;

        if (paneThreadId !== undefined) {
            useSplitLayoutStore.getState().dispatch({ threadId: paneThreadId, type: "open" });
        }

        return paneThreadId;
    }, []);
    const { isPanelOpen, isParked, keepAlive, label, panel } = useCanvasPanel(focusedThreadId, { resolveOpenThreadId });

    return (
        <div className="flex h-full">
            <div className="h-full min-w-0 flex-1">
                <ChatSplitView {...args} />
            </div>
            {isPanelOpen && (
                <div aria-label={label} className="h-full w-96 shrink-0" role="region">
                    {panel}
                </div>
            )}
            {/* As the page does: a document open in another pane stays mounted, hidden. */}
            {isParked && (
                <div aria-label={label} hidden role="region">
                    {panel}
                </div>
            )}
            {keepAlive}
        </div>
    );
};

/**
 * What is still animating in the panes (the card, its header, and the composer that mounts in the focused pane): moving focus
 * must not animate any of it.
 */
const paneAnimations = (): string[] =>
    document
        .getAnimations()
        .filter((animation) => {
            const target = (animation.effect as KeyframeEffect | null)?.target;

            return (
                animation.playState === "running" &&
                animation.effect?.getComputedTiming().iterations !== Infinity &&
                target?.closest("[data-split-view]") != null
            );
        })
        .map((animation) => {
            const target = (animation.effect as KeyframeEffect).target as Element;

            return `${animation.constructor.name} ${(animation as CSSTransition).transitionProperty ?? (animation as CSSAnimation).animationName} on <${target.tagName.toLowerCase()} class="${String(target.getAttribute("class")).slice(0, 80)}">`;
        });

/** Several chats side by side. The saved layout is seeded per story; the route's chat is always one of the panes. */
const meta = {
    args: { jwtToken: "storybook", routeThreadId: THREAD_IDS.main, sidebarSlot: null },
    component: ChatSplitView,
    decorators: [
        (Story) => (
            <SidebarProvider defaultOpen={chatDefaultOpen} sidebarNames={chatSidebarNames} style={chatSidebarStyle}>
                <div className="bg-background h-dvh w-full">
                    <Story />
                </div>
            </SidebarProvider>
        ),
    ],
    parameters: { layout: "fullscreen", msw: { handlers: handlers() } },
    // The page's wrapper for the right-hand panel, which the focused pane renders its chat's details into.
    render: (args) => <WithPanelSlot {...args} />,
    title: "Chat/Split view",
} satisfies Meta<typeof ChatSplitView>;

export default meta;

type Story = StoryObj<typeof meta>;

/** One chat: a pane with its tab strip and the live composer. */
export const OnePane: Story = {
    loaders: [async () => seed([THREAD_IDS.main])],
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("region", { name: "Plan the Q1 product launch" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT)).toBeInTheDocument();
        // The only pane cannot be closed: a split view without a chat has nothing to show.
        await expect(canvas.queryByRole("button", { name: /^Close pane/ })).not.toBeInTheDocument();
    },
};

/** Two chats: the focused one has the composer, the other a one-line stub. */
export const TwoPanes: Story = {
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.pinned])],
    play: async ({ canvas }) => {
        const wide = isWide();

        await expect(await canvas.findByRole("region", { name: "Plan the Q1 product launch" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findAllByRole("textbox", { name: "Message" }, PAGE_WAIT)).toHaveLength(1);

        if (wide) {
            await expect(await canvas.findByRole("region", { name: "Weekly team update draft" }, PAGE_WAIT)).toBeInTheDocument();
            await expect(await canvas.findByRole("button", { name: "Continue in this chat" })).toBeInTheDocument();
            await expect(canvas.getByRole("separator", { name: "Resize chats 1 and 2" })).toBeInTheDocument();

            // Flat panes (no card border or radius) with one 1px hairline divider between them, and a 40px tab strip with 28px tabs
            // (mirrored panes in RTL: sort by position).
            const [left, right] = [
                canvas.getByRole("region", { name: "Plan the Q1 product launch" }),
                canvas.getByRole("region", { name: "Weekly team update draft" }),
            ].toSorted((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left) as [HTMLElement, HTMLElement];

            await expect(Math.abs(right.getBoundingClientRect().left - left.getBoundingClientRect().right - 1)).toBeLessThan(1);
            await expect(canvas.getAllByRole("separator", { name: /^Resize chats/ })).toHaveLength(1);

            for (const pane of [left, right]) {
                const style = getComputedStyle(pane);

                await expect(style.borderTopWidth).toBe("0px");
                await expect(style.borderTopLeftRadius).toBe("0px");
            }

            await expect(left.querySelector("[data-pane-strip]")?.getBoundingClientRect().height).toBe(40);
            await expect(left.querySelector("[role=tab]")?.parentElement?.getBoundingClientRect().height).toBe(28);
        } else {
            // A phone shows the focused chat alone.
            await expect(canvas.queryByRole("button", { name: "Continue in this chat" })).not.toBeInTheDocument();
        }
    },
};

/**
 * The pane-state read fails in every pane: each visible pane says so, and no pane closes. The composer does not depend on that read.
 */
export const PaneReadFails: Story = {
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.pinned])],
    parameters: {
        msw: {
            handlers: {
                ...handlers(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...perThread(),
                    lunoraError(api.chat.composite.getThreadPaneState, "INTERNAL", "Read failed", 500),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        // Each pane reads on its own, so the second alert can arrive after the first: wait for the count, not one match.
        await waitFor(() => expect(canvas.getAllByText("Could not load this chat's details.")).toHaveLength(isWide() ? 2 : 1), PAGE_WAIT);
        await expect(await canvas.findAllByRole("textbox", { name: "Message" }, PAGE_WAIT)).toHaveLength(1);
        await expect(activeThreadIds(useSplitLayoutStore.getState().layout)).toEqual([THREAD_IDS.main, THREAD_IDS.pinned]);
    },
};

/** Three panes are the most there is room for: a chat opened beside them as a fourth pane changes nothing. */
export const CappedAtThreePanes: Story = {
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.pinned, THREAD_IDS.recent], 1)],
    play: async ({ canvas }) => {
        // The route's chat is shown by the page, so it takes focus even though the saved layout had another.
        await expect(await canvas.findByRole("region", { name: "Plan the Q1 product launch" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findAllByRole("textbox", { name: "Message" }, PAGE_WAIT)).toHaveLength(1);

        if (isWide()) {
            await expect(await canvas.findByRole("region", { name: "Weekly team update draft" }, PAGE_WAIT)).toBeInTheDocument();
            await expect(await canvas.findByRole("region", { name: "Fix flaky Playwright test" }, PAGE_WAIT)).toBeInTheDocument();

            // What opening a chat beside a pane does; the layout refuses a fourth pane.
            useSplitLayoutStore.getState().dispatch({ threadId: THREAD_IDS.older, type: "openBeside" });

            await expect(activeThreadIds(useSplitLayoutStore.getState().layout)).toEqual([THREAD_IDS.main, THREAD_IDS.pinned, THREAD_IDS.recent]);
            await expect(canvas.queryByRole("region", { name: "Rust lifetimes, explained" })).not.toBeInTheDocument();
            await expect(canvas.getByRole("region", { name: "Weekly team update draft" })).toBeInTheDocument();
            await expect(canvas.getAllByRole("button", { name: "Continue in this chat" })).toHaveLength(2);
            await expect(canvas.getAllByRole("separator", { name: /^Resize chats/ })).toHaveLength(2);
        }
    },
};

/** "Scrolling panes" on: five chats at their own widths in a strip that scrolls, with the overview above it. */
export const ScrollingPanes: Story = {
    beforeEach: () => {
        useUIStateStore.getState().setUserPreferences({ scrollingPanes: true });

        // The setting outlives a story: the next one starts without it.
        return () => useUIStateStore.getState().setUserPreferences({ scrollingPanes: false });
    },
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.pinned, THREAD_IDS.recent, THREAD_IDS.older, THREAD_IDS.project])],
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT)).toBeInTheDocument();

        if (!isWide()) {
            // A phone shows the focused chat alone, as ever.
            await expect(canvas.queryByRole("navigation", { name: "Overview of the open panes" })).not.toBeInTheDocument();

            return;
        }

        const overview = within(await canvas.findByRole("navigation", { name: "Overview of the open panes" }, PAGE_WAIT));
        const strip = document.querySelector<HTMLElement>("[data-pane-scroller]") as HTMLElement;
        const last = strip.querySelector<HTMLElement>("[data-scrolling-pane]:last-child") as HTMLElement;

        await expect(overview.getAllByRole("button")).toHaveLength(5);
        await expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
        // Out of view, a pane shows its tabs and has not mounted its chat.
        await expect(await within(last).findByText("This chat loads when it is in view.", {}, PAGE_WAIT)).toBeInTheDocument();

        const [first, second] = [...strip.querySelectorAll<HTMLElement>("[data-scrolling-pane]")] as [HTMLElement, HTMLElement];
        const before = second.offsetWidth;

        canvas.getByRole("slider", { name: "Width of pane 1" }).focus();
        // The arrow that points away from the pane widens it: the left one in a right-to-left layout.
        await userEvent.keyboard(getComputedStyle(first).direction === "rtl" ? "{ArrowLeft}" : "{ArrowRight}");
        await expect(first.offsetWidth).toBe(600);
        await expect(second.offsetWidth).toBe(before);

        // Picking a pane in the overview brings it into view with its chat and its composer.
        await userEvent.click(overview.getAllByRole("button")[4] as HTMLElement);
        await waitFor(() => expect(within(last).getByRole("textbox", { name: "Message" })).toBeVisible(), STATE_WAIT);
        await waitFor(() => {
            const [shown, view] = [last.getBoundingClientRect(), strip.getBoundingClientRect()];

            return expect(shown.left >= view.left - 1 && shown.right <= view.right + 1).toBe(true);
        }, STATE_WAIT);
        await expect(overview.getAllByRole("button")[4]).toHaveAttribute("aria-current", "true");
    },
};

/** "Scrolling panes" turned off again with five chats open: all stay, at the narrowest width a pane gets, and those out of view wait. */
export const ManyPanesWithoutScrollingPanes: Story = {
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.pinned, THREAD_IDS.recent, THREAD_IDS.older, THREAD_IDS.project])],
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT)).toBeInTheDocument();

        if (isWide()) {
            await expect(canvas.getAllByRole("separator", { name: /^Resize chats/ })).toHaveLength(4);
            await expect(canvas.queryByRole("navigation", { name: "Overview of the open panes" })).not.toBeInTheDocument();

            for (const pane of document.querySelectorAll<HTMLElement>("[data-pane-thread-id]")) {
                await expect(pane.offsetWidth).toBeGreaterThanOrEqual(359);
            }
        }
    },
};

/** A pane holds several tabs but shows only the active one: the other chats are not mounted. */
export const SeveralTabsInOnePane: Story = {
    loaders: [async () => seed([[THREAD_IDS.pinned, THREAD_IDS.main, THREAD_IDS.older]], 0, [1])],
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("region", { name: "Plan the Q1 product launch" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.queryByRole("region", { name: "Weekly team update draft" })).not.toBeInTheDocument();
        await expect(canvas.queryByRole("region", { name: "Rust lifetimes, explained" })).not.toBeInTheDocument();
        await expect(useSplitLayoutStore.getState().layout.panes[0]?.tabs).toHaveLength(3);

        // The strip names every tab, the background ones from the thread list, and the active one is selected.
        await expect(await canvas.findByRole("tab", { name: "Weekly team update draft" }, PAGE_WAIT)).toHaveAttribute("aria-selected", "false");
        await expect(canvas.getByRole("tab", { name: "Plan the Q1 product launch" })).toHaveAttribute("aria-selected", "true");
        const active = canvas.getByRole("tab", { name: "Plan the Q1 product launch" });

        const panelId = CSS.escape(active.getAttribute("aria-controls") as string);

        await expect(document.querySelector(`#${panelId}`)).toHaveAttribute("role", "tabpanel");
        // The strip is the 40px row (`--header-height`) with 28px tabs centred in it.
        await expect(canvas.getByRole("tablist", { name: "Open chats" }).closest("[data-pane-strip]")?.getBoundingClientRect().height).toBe(40);
        await expect(active.parentElement?.getBoundingClientRect().height).toBe(28);
    },
};

/** Fixed chat ids past the five fixtures: tabs with a title of their own, to fill a strip. */
const extraId = (n: number): string => `0193c1b2-7d1e-7a3c-9f00-0000000001${String(n).padStart(2, "0")}`;
const EXTRA_TITLES = [
    "Release checklist",
    "Invoice export bug",
    "Onboarding email copy",
    "Database index review",
    "Roadmap sync notes",
    "Refund policy wording",
    "Sidebar a11y audit",
];

/** Seeds one pane with every fixture chat plus `EXTRA_TITLES` as tabs, the route's chat active, and gives the extras their titles. */
const seedManyTabs = (): void => {
    const extras = EXTRA_TITLES.map((_, i) => extraId(i));

    seed([[THREAD_IDS.pinned, THREAD_IDS.older, THREAD_IDS.recent, THREAD_IDS.project, THREAD_IDS.main, ...extras]], 0, [4]);
    useSplitLayoutStore.setState({ titles: Object.fromEntries(extras.map((id, i) => [id, EXTRA_TITLES[i] as string])) });
};

/** More tabs than fit: the strip scrolls sideways and keeps every tab readable, and the menu lists them all. */
export const TabsOverflowAtNarrowWidth: Story = {
    decorators: [
        (Story) => (
            <div className="h-dvh" style={{ width: 480 }}>
                <Story />
            </div>
        ),
    ],
    loaders: [async () => seedManyTabs()],
    play: async ({ canvas }) => {
        // The tablist owns its tabs by id and holds none: the tabs sit in the scrolling strip around it.
        const list = await canvas.findByRole("tablist", { name: "Open chats" }, PAGE_WAIT);
        const tablist = list.parentElement as HTMLElement;

        await expect(within(tablist).getAllByRole("tab")).toHaveLength(12);
        await expect(tablist.scrollWidth).toBeGreaterThan(tablist.clientWidth);

        // No tab is squeezed below a readable width (`min-w-24`, 96px, since the flat strip).
        for (const tab of within(tablist).getAllByRole("tab")) {
            await expect(tab.parentElement?.getBoundingClientRect().width).toBeGreaterThanOrEqual(96);
        }

        // The tab in use is scrolled into view inside the strip.
        const selected = within(tablist).getByRole("tab", { selected: true }).getBoundingClientRect();
        const strip = tablist.getBoundingClientRect();

        await expect(selected.left).toBeGreaterThanOrEqual(strip.left - 1);
        await expect(selected.right).toBeLessThanOrEqual(strip.right + 1);

        await userEvent.click(canvas.getByRole("button", { name: "All chats in this pane" }));
        await expect(await within(document.body).findAllByRole("menuitem")).toHaveLength(12);
    },
};

/** Two panes, each with its own tabs; the focused pane's strip is the brighter one. */
export const TwoPanesWithTabs: Story = {
    // The background tabs' titles come from reading each chat, not from the sidebar's page or a seeded map.
    loaders: [
        async () =>
            seed([
                [THREAD_IDS.main, THREAD_IDS.older, THREAD_IDS.project],
                [THREAD_IDS.pinned, THREAD_IDS.recent],
            ]),
    ],
    play: async ({ canvas }) => {
        if (!isWide()) {
            return;
        }

        const tablists = await canvas.findAllByRole("tablist", { name: "Open chats" }, PAGE_WAIT);

        await expect(tablists).toHaveLength(2);
        await expect(within(tablists[0]?.parentElement as HTMLElement).getAllByRole("tab")).toHaveLength(3);
        await expect(within(tablists[1]?.parentElement as HTMLElement).getAllByRole("tab")).toHaveLength(2);

        // Picking the other pane's background tab makes it that pane's chat and focuses the pane.
        await userEvent.click(await canvas.findByRole("tab", { name: "Fix flaky Playwright test" }, STATE_WAIT));
        await waitFor(() => expect(focusedThreadIdOf(useSplitLayoutStore.getState().layout)).toBe(THREAD_IDS.recent), PAGE_WAIT);
        await expect(await canvas.findByRole("region", { name: "Fix flaky Playwright test" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** A background chat the sidebar does not list: read for its tab, which shows the status of a reply that is on its way. */
export const TabShowsStatus: Story = {
    loaders: [async () => seed([[THREAD_IDS.main, extraId(0)]])],
    parameters: {
        msw: {
            handlers: {
                ...handlers(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...perThread(),
                    lunora(api.chat.functions.getThread, ({ threadId }) =>
                        ownedBy(
                            threadId === extraId(0)
                                ? makeThread({ _id: extraId(0), status: "running", title: "Release checklist" })
                                : (BY_ID[threadId] ?? THREADS.main),
                        ),
                    ),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        const tab = await canvas.findByRole("tab", { name: "Release checklist" }, STATE_WAIT);

        await waitFor(() => expect(tab).toHaveAccessibleDescription("Streaming"), STATE_WAIT);
    },
};

/** Two tabs with the same title tell themselves apart by the last four characters of their ids. */
export const TitleCollision: Story = {
    loaders: [
        async () => {
            seed([[THREAD_IDS.main, extraId(1)]]);
        },
    ],
    parameters: {
        msw: {
            handlers: {
                ...handlers(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures(),
                    ...perThread(),
                    // A chat the sidebar does not list, with the same title: the tab reads it.
                    lunora(api.chat.functions.getThread, ({ threadId }) =>
                        ownedBy(threadId === extraId(1) ? makeThread({ _id: extraId(1), title: THREADS.main.title }) : (BY_ID[threadId] ?? THREADS.main)),
                    ),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("tab", { name: `${THREADS.main.title} #0001` }, PAGE_WAIT)).toBeInTheDocument();
        await expect(canvas.getByRole("tab", { name: `${THREADS.main.title} #0101` })).toBeInTheDocument();
    },
};

/** Closing the active tab shows its neighbour, and closing the last tab of a pane closes the pane. */
export const ClosingTabs: Story = {
    loaders: [async () => seed([[THREAD_IDS.main, THREAD_IDS.pinned], THREAD_IDS.recent])],
    play: async ({ canvas }) => {
        if (!isWide()) {
            return;
        }

        await userEvent.click(await canvas.findByLabelText("Close tab 1 of 2: Plan the Q1 product launch", undefined, PAGE_WAIT));
        await waitFor(() => expect(useSplitLayoutStore.getState().layout.panes[0]).toEqual({ active: 0, tabs: [THREAD_IDS.pinned] }), PAGE_WAIT);

        await userEvent.click(await canvas.findByLabelText("Close tab 1 of 1: Weekly team update draft", undefined, PAGE_WAIT));
        await waitFor(() => expect(activeThreadIds(useSplitLayoutStore.getState().layout)).toEqual([THREAD_IDS.recent]), PAGE_WAIT);
    },
};

/** A reply is still arriving in the chat that does not have focus: it keeps streaming, and the focused chat is untouched. */
export const BackgroundPaneStreaming: Story = {
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.older])],
    parameters: { msw: { handlers: handlers(THREAD_IDS.older) } },
    play: async ({ canvas }) => {
        if (!isWide()) {
            await expect(await canvas.findByRole("region", { name: "Plan the Q1 product launch" }, PAGE_WAIT)).toBeInTheDocument();

            return;
        }

        await expect(await canvas.findByText(/Meet the new Neore/i, undefined, STATE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findByRole("button", { name: "Continue in this chat" })).toBeInTheDocument();
        await expect(await canvas.findAllByRole("textbox", { name: "Message" })).toHaveLength(1);
    },
};

/** Below 768px the split is off: the focused chat shows alone, and the others stay reachable from the sidebar. */
export const NarrowViewport: Story = {
    beforeEach: () => {
        const original = globalThis.matchMedia.bind(globalThis);
        const spy = spyOn(globalThis, "matchMedia").mockImplementation((query: string) =>
            query === DESKTOP_QUERY
                ? ({ addEventListener: () => {}, matches: false, media: query, removeEventListener: () => {} } as unknown as MediaQueryList)
                : original(query),
        );

        return () => spy.mockRestore();
    },
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.pinned])],
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("region", { name: "Plan the Q1 product launch" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await canvas.findAllByRole("textbox", { name: "Message" }, PAGE_WAIT)).toHaveLength(1);
        await expect(canvas.queryByRole("region", { name: "Weekly team update draft" })).not.toBeInTheDocument();
        await expect(canvas.queryByRole("separator", { name: /^Resize chats/ })).not.toBeInTheDocument();
    },
};

/** Opens a second chat, types in it, moves focus to the first chat and back: the draft is where it was left. */
export const DraftKeptAcrossFocus: Story = {
    loaders: [async () => seed([THREAD_IDS.main])],
    play: async ({ canvas, step }) => {
        if (!isWide()) {
            // One chat shows on a phone, so there is no other pane to move focus to.
            await expect(await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT)).toBeInTheDocument();

            return;
        }

        await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);

        await step("open a second chat", async () => {
            // What the thread row's "Open in split view" does.
            useSplitLayoutStore.getState().dispatch({ threadId: THREAD_IDS.pinned, type: "openBeside" });
            await expect(await canvas.findByRole("region", { name: "Weekly team update draft" }, PAGE_WAIT)).toBeInTheDocument();
        });

        await step("type a draft in the focused pane", async () => {
            const box = await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);

            await userEvent.click(box);
            await userEvent.keyboard("Remind everyone about Friday");
            await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).toHaveTextContent("Remind everyone about Friday"));
        });

        await step("focus the other pane", async () => {
            // A reasoning block closes itself a moment after it is shown, and its chevron turns as it does. That is not the focus move: wait
            // for the block to have closed and its turn to have ended, so only an animation the focus move itself starts counts.
            const triggers = await canvas.findAllByRole("button", { name: /^Thought for/ }, PAGE_WAIT);

            for (const trigger of triggers) {
                await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"), STATE_WAIT);
            }

            await waitFor(() => expect(paneAnimations()).toEqual([]), PAGE_WAIT);
            await userEvent.click(await canvas.findByRole("button", { name: "Focus chat: Plan the Q1 product launch" }));
            await expect(paneAnimations()).toEqual([]);
            await waitFor(() => expect(canvas.getByRole("region", { name: "Plan the Q1 product launch" })).toHaveAttribute("data-focused"));
            await expect(await canvas.findAllByRole("textbox", { name: "Message" })).toHaveLength(1);
            await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).not.toHaveTextContent("Remind everyone about Friday"));
            // The chat that lost focus shows the stub where its composer was.
            await expect(canvas.getByRole("button", { name: "Continue in this chat" })).toBeInTheDocument();
        });

        await step("and back", async () => {
            await waitFor(() => expect(paneAnimations()).toEqual([]), PAGE_WAIT);
            await userEvent.click(await canvas.findByRole("button", { name: "Continue in this chat" }));
            await waitFor(() => expect(canvas.getByRole("region", { name: /^Weekly team update draft/ })).toHaveAttribute("data-focused"));
            await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).toHaveTextContent("Remind everyone about Friday"));
            // The stub took focus with it when it went: it lands in the composer, not on the page.
            await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).toHaveFocus());
            await expect(paneAnimations()).toEqual([]);
        });
    },
};

/** A chat locked again takes its document with it: no panel, no hidden copy, and the document's text is nowhere in the page. */
export const CanvasClosesWhenItsChatLocks: Story = {
    // The editor is a large chunk of its own. Loaded before the play, so that building it does not count against the wait for its text.
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.older]), async () => await import("@neore/ui/components/tiptap-canvas-editor")],
    render: (args) => <WithCanvasPanel {...args} />,
    play: async ({ canvas, step }) => {
        await step("open a document in the chat", async () => {
            await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);
            useChatUIStore.getState().openCanvas(DOCUMENT_ID, THREAD_IDS.main);

            const panel = await canvas.findByRole("region", { name: "Canvas" }, PAGE_WAIT);

            await expect(await within(panel).findByText("Onboarding, billing and docs go out together.", undefined, STATE_WAIT)).toBeInTheDocument();
        });

        await step("lock the chat: the panel, the hidden copy and the text all go", async () => {
            // A relock is announced only for a chat that was unlocked, so the story unlocks it first.
            rememberUnlockProof(THREAD_IDS.main, "storybook-proof", Date.now() + 60_000);
            forgetUnlockProof(THREAD_IDS.main);

            await waitFor(() => expect(useChatUIStore.getState().isCanvasOpen).toBe(false), PAGE_WAIT);
            await expect(canvas.queryByRole("region", { name: "Canvas", hidden: true })).not.toBeInTheDocument();
            await expect(document.body.textContent ?? "").not.toContain("Onboarding, billing and docs go out together.");
        });
    },
};

/**
 * A document opened from the focused chat belongs to that chat: focus moving to another pane hides the side panel, and focus
 * back to the chat shows the document again, with its content.
 */
export const CanvasStaysWithItsChat: Story = {
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.older])],
    render: (args) => <WithCanvasPanel {...args} />,
    play: async ({ canvas, step }) => {
        documentUpdate.mockClear();

        await step("open a document from the focused chat", async () => {
            await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);
            // What a document card's "open" does: the document and the chat it was made in.
            useChatUIStore.getState().openCanvas(DOCUMENT_ID, THREAD_IDS.main);

            const panel = await canvas.findByRole("region", { name: "Canvas" }, PAGE_WAIT);

            // The editor is a lazy chunk, so its text can arrive after the panel does.
            await expect(await within(panel).findByText("Onboarding, billing and docs go out together.", undefined, STATE_WAIT)).toBeInTheDocument();
            // Let the editor finish mounting before judging whether it saved.
            await new Promise((resolve) => {
                setTimeout(resolve, 500);
            });
            await expect(documentUpdate).not.toHaveBeenCalled();
        });

        if (!isWide()) {
            // One chat shows on a phone, so there is no other pane to move focus to.
            return;
        }

        await step("focus the other chat: the document stays with its chat", async () => {
            await userEvent.click(await canvas.findByRole("button", { name: "Focus chat: Rust lifetimes, explained" }));
            await waitFor(() => expect(canvas.getByRole("region", { name: "Rust lifetimes, explained" })).toHaveAttribute("data-focused"));
            // Hidden, not gone: the editor stays mounted so edits that are not saved yet survive the trip.
            await expect(canvas.queryByRole("region", { name: "Canvas" })).not.toBeInTheDocument();

            // A hidden element has no accessible name, so it is found by its label.
            const parked = canvas.getAllByRole("region", { hidden: true }).find((region) => region.getAttribute("aria-label") === "Canvas");

            await expect(parked).toBeDefined();

            await expect(parked).not.toBeVisible();
            await expect(within(parked as HTMLElement).getByText("Onboarding, billing and docs go out together.")).toBeInTheDocument();
        });

        await step("and back: the document is shown again", async () => {
            await userEvent.click(await canvas.findByRole("button", { name: "Focus chat: Plan the Q1 product launch" }));
            const panel = await canvas.findByRole("region", { name: "Canvas" }, PAGE_WAIT);

            await expect(await within(panel).findByText("Onboarding, billing and docs go out together.", undefined, STATE_WAIT)).toBeInTheDocument();
        });
    },
};

/** The prompt that opened the route is in the composer once. Moving focus away and back keeps the draft typed over it. */
export const RoutePromptKeptAcrossFocus: Story = {
    args: { initialMessage: "Prompt from the home page" },
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.pinned])],
    play: async ({ canvas, step }) => {
        await step("the prompt is in the composer", async () => {
            const box = await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);

            await waitFor(() => expect(box).toHaveTextContent("Prompt from the home page"));
        });

        if (!isWide()) {
            return;
        }

        await step("replace the prompt with a draft", async () => {
            const box = await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);

            await userEvent.click(box);
            await userEvent.clear(box);
            await userEvent.keyboard("My own draft");
            await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).toHaveTextContent("My own draft"));
        });

        await step("focus the other pane and back", async () => {
            // The other pane shows the stub, as in the draft story.
            await userEvent.click(await canvas.findByRole("button", { name: "Continue in this chat" }, PAGE_WAIT));
            const other = await canvas.findByRole("region", { name: /^Weekly team update draft/ }, PAGE_WAIT);

            await waitFor(() => expect(other).toHaveAttribute("data-focused"));
            await userEvent.click(await canvas.findByRole("button", { name: "Focus chat: Plan the Q1 product launch" }, PAGE_WAIT));
            // The pane's name ends with "Unsent draft" while its draft is parked, so the match is by prefix.
            await waitFor(() => expect(canvas.getByRole("region", { name: /^Plan the Q1 product launch/ })).toHaveAttribute("data-focused"));
        });

        await step("the draft is back, and the prompt is not written over it", async () => {
            await waitFor(() => expect(canvas.getByRole("textbox", { name: "Message" })).toHaveTextContent("My own draft"));
            await expect(canvas.getByRole("textbox", { name: "Message" })).not.toHaveTextContent("Prompt from the home page");
        });
    },
};

/** On a phone a document covers the page. Out of sight, as its chat has lost the focus, it must not hold the Tab key of the chat that is shown. */
export const PhoneHiddenDocumentLeavesTheKeys: Story = {
    ...PHONE,
    loaders: [async () => seed([THREAD_IDS.main, THREAD_IDS.older])],
    render: (args) => <WithCanvasPanel {...args} />,
    play: async ({ canvas }) => {
        await canvas.findByRole("textbox", { name: "Message" }, PAGE_WAIT);
        useChatUIStore.getState().openCanvas(DOCUMENT_ID, THREAD_IDS.main);
        await expect(await canvas.findByRole("dialog", { name: "Launch notes" }, PAGE_WAIT)).toHaveFocus();

        useSplitLayoutStore.getState().dispatch({ threadId: THREAD_IDS.older, type: "open" });
        await waitFor(() => expect(canvas.queryByRole("dialog", { name: "Launch notes" })).not.toBeInTheDocument());

        (document.activeElement as HTMLElement | null)?.blur();
        await userEvent.tab();
        await expect(document.body).not.toHaveFocus();
    },
};
