import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { useCommandDialogStore } from "@/components/command-dialog-store";
import { clearAnswers } from "@/features/chat/thread-list/lib/pending-answers";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import useFeedbackStore from "@/features/feedback/stores/feedback-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatIndexRoute } from "@/routes/(chat)/chat/index";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { ago, DAY, HOUR, MINUTE } from "@/storybook/clock";
import { assistantMessage, chatFixtures, pageOf, thread, THREAD_IDS, THREADS, userMessage } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { sharedFixtures } from "@/storybook/fixtures/shared";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers, lunoraIdle } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";
import { animationsEnded, exitAnimationEnded, expectInPage, PHONE } from "@/storybook/play";

// Page data arrives after the route loads; under a loaded machine that can outlast the 1 s default of `find*`.
const PAGE_WAIT = { timeout: 15_000 } as const;

/** Stable ids for the extra threads: UUIDs, so the sidebar accepts them as thread ids. */
const SIDEBAR_IDS = {
    archived: "0193c1b2-7d1e-7a3c-9f00-000000000011",
    branch: "0193c1b2-7d1e-7a3c-9f00-000000000012",
    needsYou: "0193c1b2-7d1e-7a3c-9f00-000000000013",
    snoozed: "0193c1b2-7d1e-7a3c-9f00-000000000014",
    working: "0193c1b2-7d1e-7a3c-9f00-000000000015",
} as const;

/** One thread in each section the bar can show, plus a branch under the open thread. */
const SIDEBAR_THREADS = [
    ...Object.values(THREADS),
    thread({
        _id: SIDEBAR_IDS.needsYou,
        awaitingInput: "approval",
        lastReplyAt: ago(5 * MINUTE),
        title: "Deploy the billing migration",
        updatedAt: ago(5 * MINUTE),
    }),
    thread({ _id: SIDEBAR_IDS.working, lastReplyAt: ago(MINUTE), status: "running", title: "Draft the launch email sequence", updatedAt: ago(MINUTE) }),
    thread({ _id: SIDEBAR_IDS.snoozed, snoozedUntil: ago(-2 * HOUR), title: "Follow up with the design agency" }),
    thread({ _id: SIDEBAR_IDS.archived, lastReplyAt: ago(20 * DAY), status: "archived", title: "Old onboarding survey", updatedAt: ago(20 * DAY) }),
    thread({ _id: SIDEBAR_IDS.branch, title: "Owners and due dates" }),
];

const SIDEBAR_RELATIONSHIPS = [{ parentThreadId: THREAD_IDS.main, threadId: SIDEBAR_IDS.branch }];

/** Everything the page reads, with the sidebar's richer thread list. */
const sidebarFixtures = () => [...userFixtures(), ...shellFixtures(), ...chatFixtures({ relationships: SIDEBAR_RELATIONSHIPS, threads: SIDEBAR_THREADS })];

/** The thread list's region: the dock, the section bar and the cards all live in the left sidebar. */
const sidebar = async (canvasElement: HTMLElement) => {
    const root = within(canvasElement);

    await root.findByRole("link", { name: "Plan the Q1 product launch" }, PAGE_WAIT);
    await lunoraIdle();

    return root;
};

/** The section bar and its buttons, once the list has published its counts. */
const sectionButton = async (canvasElement: HTMLElement, name: RegExp) => {
    const root = await sidebar(canvasElement);
    const bar = await root.findByRole("group", { name: "Chat sections (shift-click to show several)" }, PAGE_WAIT);

    return within(bar).findByRole("button", { name }, PAGE_WAIT);
};

/**
 * The left sidebar of the chat: two-line thread cards grouped by pin, project and date, the section bar that filters them,
 * and the dock with New chat, the filter menu and Add project. The search field is in the window's top bar.
 */
const meta = {
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/$threadId", route: ThreadRoute },
        ],
        url: `/chat/${THREAD_IDS.main}`,
    },
    // The section choice is saved in this browser; every story starts from the full list.
    beforeEach: () => {
        useThreadListUIStore.setState({ isSelectionMode: false, searchQuery: "", sectionFilter: ["active"] });

        // An answer given in a story waits in the tab's memory: it ends with the story, so no later one shows it or its error.
        return clearAnswers;
    },
    component: StoryPage,
    parameters: {
        layout: "fullscreen",
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(...sidebarFixtures()),
            },
        },
    },
    title: "Pages/Chat sidebar",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Every active thread: the one that needs an approval on top, then the unread replies, the running one, and the rest by pin and date. */
export const AllSections: Story = {
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByRole("link", { name: "Deploy the billing migration" }, PAGE_WAIT)).toBeInTheDocument();
        const active = await root.findByRole("button", { name: /^Active, \d+$/ }, PAGE_WAIT);

        await expect(active).toHaveAttribute("aria-pressed", "true");
        // The pressed cell says its name, as a phone has no hover to ask for it; the others show theirs only where they fit. Polled: a
        // phone's sheet is still opening when the bar is found.
        await waitFor(async () => await expect(within(active).getByText("Active")).toBeVisible(), PAGE_WAIT);
        // Only the live list knows what was read, so this section can come after the rows.
        await expect(await root.findByRole("button", { name: /^To review\s*,\s*3$/ }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await root.findByRole("link", { name: "Draft the launch email sequence" }, PAGE_WAIT)).toBeInTheDocument();
        // Archived and snoozed threads wait behind their own sections.
        await expect(root.queryByRole("link", { name: "Old onboarding survey" })).not.toBeInTheDocument();
        await expect(root.queryByRole("link", { name: "Follow up with the design agency" })).not.toBeInTheDocument();
    },
};

const INPUT_NEEDED_THREAD = thread({
    _id: "0193c1b2-7d1e-7a3c-9f00-000000000041",
    inputNeededUntil: ago(-20 * MINUTE),
    status: "running",
    title: "Publish the package",
    updatedAt: ago(MINUTE),
});

/** A command the assistant left running waits for the person: the chat says so while its reply goes on. */
export const InputNeeded: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ threads: [THREADS.main, INPUT_NEEDED_THREAD] })),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByRole("link", { name: "Publish the package" }, PAGE_WAIT)).toBeInTheDocument();
        // Said to a screen reader too, so the text is there more than once: the last one is the row's second line.
        const said = await root.findAllByText("Input needed for a command on your computer", undefined, PAGE_WAIT);

        await expect(said.at(-1)).toBeVisible();
    },
};

/** A click on one section shows only that section; the open thread stays in view. */
export const ArchivedOnly: Story = {
    play: async ({ canvasElement }) => {
        await userEvent.click(await sectionButton(canvasElement, /^Archived, \d+$/));
        const root = within(canvasElement);

        await expect(await root.findByRole("link", { name: "Old onboarding survey" }, PAGE_WAIT)).toBeInTheDocument();
        await waitFor(() => expect(root.queryByRole("link", { name: "Pricing page copy" })).not.toBeInTheDocument());
        await expect(root.getByRole("link", { name: "Plan the Q1 product launch" })).toBeInTheDocument();
    },
};

/** Chats other people shared are a section of the bar, there only when there are some: a click opens them, a click on Active comes back. */
export const SharedWithMe: Story = {
    beforeEach: () => {
        useUIStateStore.getState().setUserPreferences({ sharedViewUsers: undefined });
        // Archived starts collapsed, as for a new person, whatever an earlier story opened.
        localStorage.removeItem("neore-collapsed-groups");
    },
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...sidebarFixtures(), ...sharedFixtures()) } } },
    play: async ({ canvasElement }) => {
        await userEvent.click(await sectionButton(canvasElement, /^Shared, \d+$/));
        const root = within(canvasElement);

        await expect(await root.findByRole("link", { name: /Quarterly planning notes/ }, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.queryByRole("link", { name: "Pricing page copy" })).not.toBeInTheDocument();
        await expect(root.getByRole("button", { name: /^Shared, \d+$/ })).toHaveAttribute("aria-pressed", "true");

        await userEvent.click(root.getByRole("button", { name: /^Active/ }));
        await expect(await root.findByRole("link", { name: "Pricing page copy" }, PAGE_WAIT)).toBeInTheDocument();

        // A section picked from Shared opens, as one picked from the own list does.
        await userEvent.click(root.getByRole("button", { name: /^Shared, \d+$/ }));
        await userEvent.click(await root.findByRole("button", { name: "Archived" }, PAGE_WAIT));
        await expect(await root.findByRole("link", { name: "Old onboarding survey" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** Shift-click adds a section to the ones shown. */
export const SnoozedAndArchived: Story = {
    play: async ({ canvasElement }) => {
        // One user-event session, so the held Shift reaches the second click.
        const user = userEvent.setup();

        await user.click(await sectionButton(canvasElement, /^Snoozed, \d+$/));
        await user.keyboard("{Shift>}");
        await user.click(await sectionButton(canvasElement, /^Archived, \d+$/));
        await user.keyboard("{/Shift}");
        const root = within(canvasElement);

        await expect(await root.findByRole("link", { name: "Follow up with the design agency" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await root.findByRole("link", { name: "Old onboarding survey" }, PAGE_WAIT)).toBeInTheDocument();
        await waitFor(() => expect(root.queryByRole("link", { name: "Pricing page copy" })).not.toBeInTheDocument());
    },
};

/** The dock's filter menu holds the category and tags, and the list's other actions. */
export const FilterMenu: Story = {
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await userEvent.click(await root.findByRole("button", { name: "Search filters" }, PAGE_WAIT));
        const menu = within(document.body);

        await expect(await menu.findByRole("menuitem", { name: /Category/ }, PAGE_WAIT)).toBeInTheDocument();
        await expect(menu.getByRole("menuitem", { name: /New group chat/ })).toBeInTheDocument();
        await expect(menu.getByRole("menuitem", { name: /Select multiple chats/ })).toBeInTheDocument();
        await expect(menu.getByRole("menuitem", { name: /Keyboard shortcuts/ })).toBeInTheDocument();
    },
};

/** What the signed-in persona (`user_pro`) searched before, on this device. */
const RECENT_SEARCHES = [
    { query: "launch", type: "threads" },
    { query: "refund policy", type: "messages" },
    { query: "pricing page copy for the enterprise plan with annual billing and seat discounts", type: "threads" },
    { query: "design agency", type: "threads" },
];

const RECENT_SEARCHES_KEY = "neore-recent-searches:user_pro";

/** The empty search field offers the past searches: the arrows move through them and Enter runs one again. */
export const RecentSearches: Story = {
    beforeEach: () => {
        localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(RECENT_SEARCHES));

        return () => {
            localStorage.removeItem(RECENT_SEARCHES_KEY);
            useThreadListUIStore.setState({ isSearchOpen: false, searchQuery: "" });
        };
    },
    play: async ({ canvasElement }) => {
        const root = within(canvasElement.ownerDocument.body);

        // A phone's search is a screen of its own, which lists them.
        if (globalThis.matchMedia("(max-width: 767px)").matches) {
            await userEvent.click(await root.findByRole("button", { name: /^Toggle chat list/u }, PAGE_WAIT));
            await userEvent.click(await root.findByRole("button", { name: "Search" }, PAGE_WAIT));
            await userEvent.click(await root.findByRole("button", { name: "refund policy" }, PAGE_WAIT));
            await expect(root.getByRole("combobox")).toHaveValue("refund policy");

            return;
        }

        const field = await root.findByRole("combobox", { name: "Search chats and messages" }, PAGE_WAIT);

        await userEvent.click(field);

        const list = await root.findByRole("listbox", { name: "Recent searches" }, PAGE_WAIT);

        await expect(within(list).getAllByRole("option")).toHaveLength(RECENT_SEARCHES.length);
        await userEvent.keyboard("{ArrowDown}{ArrowDown}");
        await expect(within(list).getByRole("option", { name: /refund policy/ })).toHaveAttribute("aria-selected", "true");
    },
};

/** "Send feedback" in the account menu opens the dialog, which the app mounts once, at its root. */
export const SendFeedbackFromTheAccountMenu: Story = {
    // The dialog's store outlives a story: the next one starts with it closed and never opened.
    beforeEach: () => () => {
        useFeedbackStore.setState({ hasOpened: false, isOpen: false });
    },
    play: async ({ canvasElement }) => {
        const page = within(canvasElement.ownerDocument.body);

        // A phone's account menu is at the foot of the chat list's sheet, and its entries are plain buttons.
        if (globalThis.matchMedia("(max-width: 767px)").matches) {
            await userEvent.click(await page.findByRole("button", { name: /^Toggle chat list/u }, PAGE_WAIT));
            await userEvent.click(await page.findByRole("button", { name: /pro@neore\.test/u }, PAGE_WAIT));
            await userEvent.click(await page.findByRole("button", { name: "Send feedback" }, PAGE_WAIT));
        } else {
            await userEvent.click(await page.findByRole("button", { name: "Open user menu" }, PAGE_WAIT));
            await userEvent.click(await page.findByRole("menuitem", { name: "Send feedback" }, PAGE_WAIT));
        }

        await expect(await page.findByRole("dialog", { name: "Send feedback" }, PAGE_WAIT)).toBeVisible();
    },
};

/** How far the middle of the search in the top bar is from the middle of the chat panel under it. */
const searchOffset = (root: HTMLElement): number => {
    const box = (selector: string): DOMRect | undefined => root.querySelector(selector)?.getBoundingClientRect();
    const field = box("[data-shell-bar] [data-search-field]");
    const panel = box("[data-focus-area='thread']");

    if (!field || !panel) {
        return NaN;
    }

    return Math.abs((field.left + field.right) / 2 - (panel.left + panel.right) / 2);
};

/** The search stands in the middle of the chat, with the details panel open too. */
export const SearchAboveTheChat: Story = {
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        // A phone has no bar.
        if (globalThis.matchMedia("(max-width: 767px)").matches) {
            return;
        }

        await waitFor(() => expect(searchOffset(canvasElement)).toBeLessThan(1), PAGE_WAIT);
        await userEvent.click(root.getByRole("button", { name: "Toggle chat details" }));
        await root.findByRole("complementary", { name: "Chat details" }, PAGE_WAIT);
        await waitFor(() => expect(searchOffset(canvasElement)).toBeLessThan(1), PAGE_WAIT);
    },
};

/** The account's picture at the foot of the rail opens its menu while the chat list, which carries the account too, is folded away. */
export const AccountFromTheRail: Story = {
    play: async ({ canvasElement }) => {
        // A phone has no rail: its menu carries the account.
        if (globalThis.matchMedia("(max-width: 767px)").matches) {
            return;
        }

        // Not on the signed-out page that stands in while the chat loads: it has a button of the same name.
        const root = await sidebar(canvasElement);
        const page = within(canvasElement.ownerDocument.body);
        const toggle = root.getByRole("button", { name: "Toggle chat list" });

        await userEvent.click(toggle);
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        await userEvent.click(root.getByRole("button", { name: "Open user menu" }));

        const menu = await page.findByRole("menu", undefined, PAGE_WAIT);

        // The menu fades in.
        await waitFor(() => expect(page.getByRole("menuitem", { name: "Log out" })).toBeVisible(), PAGE_WAIT);

        // The app keeps the list folded for the next visit, and so for the next story.
        await userEvent.keyboard("{Escape}");
        await exitAnimationEnded(menu);
        await waitFor(() => expect(page.queryByRole("menu")).not.toBeInTheDocument());
        await userEvent.click(toggle);
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
    },
};

/** Hovering a card shows Pin, Snooze, Archive and the options menu. */
export const RowActions: Story = {
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);
        const link = await root.findByRole("link", { name: "Pricing page copy" }, PAGE_WAIT);

        await userEvent.hover(link);
        await expect(await root.findByRole("button", { name: "Pin chat: Pricing page copy" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.getByRole("button", { name: "Snooze chat: Pricing page copy" })).toBeInTheDocument();
        await expect(root.getByRole("button", { name: "Archive chat: Pricing page copy" })).toBeInTheDocument();
        await expect(root.getByRole("button", { name: "Chat options: Pricing page copy" })).toBeInTheDocument();
    },
};

const HOST_THREAD = thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000031", runner: "host", title: "Refactor the billing worker" });
/** On another computer: the filter leaves it out. */
const SERVER_THREAD = thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000032", runner: "host", title: "Nightly build triage" });

/** "Runs on" narrows the list to the chats of one paired computer. */
export const FilterByComputer: Story = {
    beforeEach: () => () => useThreadListUIStore.setState({ selectedRunner: undefined }),
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ threads: [THREADS.main, HOST_THREAD, SERVER_THREAD] }),
                    lunora(api.devices.functions.listDevices, [
                        { _id: "device_nova", createdAt: ago(60 * DAY), name: "nova", platform: "linux", toolNames: [], updateRequired: false },
                    ] as never),
                    lunora(api.acp.computer_threads.listComputerThreads, { threads: [HOST_THREAD] } as never),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);
        const menu = within(document.body);

        await userEvent.click(await root.findByRole("button", { name: "Search filters" }, PAGE_WAIT));
        await userEvent.click(await menu.findByRole("menuitem", { name: "Runs on" }, PAGE_WAIT));
        await userEvent.click(await menu.findByRole("menuitemradio", { name: "nova" }, PAGE_WAIT));

        await waitFor(() => expect(root.queryByRole("link", { hidden: true, name: "Nightly build triage" })).not.toBeInTheDocument(), PAGE_WAIT);
        await expect(root.getByRole("link", { hidden: true, name: "Refactor the billing worker" })).toBeInTheDocument();
    },
};

/** The snooze menu's last choice has no end: the chat waits until its owner wakes it. */
export const SnoozeMenu: Story = {
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        // By keyboard: the row's buttons take a pointer only under a real hover, which a synthetic one is not.
        const trigger = await root.findByRole("button", { name: "Snooze chat: Pricing page copy" }, PAGE_WAIT);

        trigger.focus();
        await userEvent.keyboard("{Enter}");

        const menu = within(document.body);

        await expect(await menu.findByRole("menuitem", { name: "Snooze until I wake it" }, PAGE_WAIT)).toBeInTheDocument();
        // Nothing to wake: this chat is not snoozed.
        await expect(menu.queryByRole("menuitem", { name: "Unsnooze" })).not.toBeInTheDocument();
    },
};

/** A chat with an open pull request can wait for it to change. One that did came back by itself, and its row says what happened. */
export const SnoozeUntilPullRequestChanges: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        relationships: SIDEBAR_RELATIONSHIPS,
                        threads: SIDEBAR_THREADS.map((row) =>
                            row._id === THREAD_IDS.older
                                ? { ...row, snoozeWake: { at: ago(HOUR), number: 128, reason: "checks_failed", repository: "acme/site" } }
                                : row,
                        ),
                    }),
                    lunora(api.source_control.pr_thread_attach.countsForThreads, [{ count: 1, open: 1, threadId: THREAD_IDS.project }]),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByText("#128: checks failed", undefined, PAGE_WAIT)).toBeInTheDocument();
        await root.findByLabelText("Linked pull requests: 1", undefined, PAGE_WAIT);

        const trigger = await root.findByRole("button", { name: "Snooze chat: Pricing page copy" }, PAGE_WAIT);

        trigger.focus();
        await userEvent.keyboard("{Enter}");
        await expect(await within(document.body).findByRole("menuitem", { name: "Snooze until its pull request changes" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** Control held after the key left of 1: the recent chats, the one a release would open marked. */
export const RecentChatSwitcher: Story = {
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);
        const user = userEvent.setup();

        await user.keyboard("{Control>}[Backquote][Backquote]");
        const list = await root.findByTestId("recent-chat-switcher", undefined, PAGE_WAIT);

        await expect(within(list).getByText("Plan the Q1 product launch")).toBeInTheDocument();
        await expect(list.querySelectorAll("[data-chosen]")).toHaveLength(1);
    },
};

const TAGS = [
    { _id: "tag_team", color: "blue", name: "team", order: 0 },
    { _id: "tag_marketing", color: "green", name: "marketing", order: 1 },
];

/** One card for each second-line state: tags, a chat on the user's computer, a temporary chat, a locked chat, a long title. */
const ROW_STATE_THREADS = [
    THREADS.main,
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000021", tagIds: ["tag_team", "tag_marketing"], title: "Weekly team update draft" }),
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000022", runner: "host", title: "Refactor the billing worker" }),
    // A temporary chat: its expiry is on the list row, not on the stored thread type.
    { ...thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000023", title: "Brainstorm names" }), expiresAt: ago(-3 * HOUR) },
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000024", lockedAt: ago(DAY), title: "Salary review notes" }),
    thread({
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000025",
        title: "A very long thread title that keeps going well past the width of the sidebar card so it has to be cut",
    }),
];

/** The second line of each card says what is true of its thread; a locked chat shows nothing about itself. */
export const CardStates: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ tags: TAGS as never, threads: ROW_STATE_THREADS })),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByText("team", undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.getByText("Runs on your computer")).toBeInTheDocument();
        await expect(root.getByRole("link", { name: "Locked chat" })).toBeInTheDocument();
        await expect(root.getByRole("link", { name: /^A very long thread title/ })).toBeInTheDocument();
    },
};

const WAITING_IDS = {
    approval: "0193c1b2-7d1e-7a3c-9f00-000000000042",
    long: "0193c1b2-7d1e-7a3c-9f00-000000000044",
    more: "0193c1b2-7d1e-7a3c-9f00-000000000043",
    question: "0193c1b2-7d1e-7a3c-9f00-000000000041",
} as const;

/** The longest question the server keeps: 200 characters, cut where the row's one line gives out. */
const LONG_QUESTION =
    "Before I rewrite the contract's termination clause, which of the three notice periods in the draft did the client's lawyers agree to, and should the penalty for late delivery stay in the final text too?";

/** Four chats that wait: a question, a question with two more open, an approval and a very long question. */
const WAITING_THREADS = [
    THREADS.main,
    thread({ _id: WAITING_IDS.question, awaitingInput: "question", lastReplyAt: ago(5 * MINUTE), title: "Pick a launch date", updatedAt: ago(5 * MINUTE) }),
    thread({ _id: WAITING_IDS.more, awaitingInput: "question", lastReplyAt: ago(6 * MINUTE), title: "Plan the Q1 budget", updatedAt: ago(6 * MINUTE) }),
    thread({
        _id: WAITING_IDS.approval,
        awaitingInput: "approval",
        lastReplyAt: ago(7 * MINUTE),
        title: "Deploy the billing migration",
        updatedAt: ago(7 * MINUTE),
    }),
    thread({
        _id: WAITING_IDS.long,
        awaitingInput: "question",
        lastReplyAt: ago(8 * MINUTE),
        title: "Review the contract changes",
        updatedAt: ago(8 * MINUTE),
    }),
];

/** What the one read of the waiting chats answers: the time is of the oldest open request, not of the last message. */
const WAITING_DETAILS = {
    chats: [
        { count: 1, preview: "Should the launch be on the 12th or the 19th of January?", since: ago(3 * HOUR), threadId: WAITING_IDS.question },
        { count: 3, preview: "Which cost centre should the agency's invoice go to?", since: ago(26 * HOUR), threadId: WAITING_IDS.more },
        { count: 1, since: ago(40 * MINUTE), threadId: WAITING_IDS.approval },
        { count: 1, preview: LONG_QUESTION, since: ago(2 * DAY), threadId: WAITING_IDS.long },
    ],
    commandWaits: 0,
    complete: true,
} as ReturnOf<typeof api.chat.composite.getWaitingDetails>;

/**
 * A chat that waits shows the question itself on its last line, how long its oldest request has waited, and "+N" for the requests
 * beyond the first. An approval keeps its general sentence, and a very long question is cut to one line, whole in the tooltip.
 */
export const WaitingChats: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ threads: WAITING_THREADS, waiting: WAITING_DETAILS })),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        // The question is the title link's description; the status region keeps the general sentence.
        await expect(
            await root.findByRole("link", { description: "Should the launch be on the 12th or the 19th of January?", name: "Pick a launch date" }, PAGE_WAIT),
        ).toBeInTheDocument();
        await expect(
            await root.findByRole("link", { description: /^Which cost centre should the agency's invoice go to\?/, name: "Plan the Q1 budget" }, PAGE_WAIT),
        ).toBeInTheDocument();
        await expect(root.getByText("+2")).toBeInTheDocument();
        // An approval says the general sentence, in the status region and on its line; so do the questions in their status regions.
        await expect(await root.findByRole("link", { name: "Deploy the billing migration" }, PAGE_WAIT)).not.toHaveAccessibleDescription();
        await expect(root.getAllByText("Waiting for your approval")).toHaveLength(2);
        await expect(root.getAllByText(LONG_QUESTION).length).toBeGreaterThan(0);
        await expect(root.getAllByText("Waiting for your answer").length).toBeGreaterThanOrEqual(3);
    },
};

/** With chats waiting, the command palette offers to go to the next one and shows its key. */
export const PaletteNextWaitingChat: Story = {
    // The chat rows hold buttons inside their option (axe `nested-interactive`), as in `Pages/Chat` › Command Palette Open.
    parameters: { ...WaitingChats.parameters, a11y: { test: "todo" } },
    // The palette lives in a store: left open it would cover the next story.
    beforeEach: () => () => useCommandDialogStore.getState().close(),
    play: async ({ canvasElement }) => {
        await sidebar(canvasElement);
        useCommandDialogStore.getState().openCommandPalette();

        const entry = await screen.findByRole("option", { name: /^Go to the next chat that needs you/ }, PAGE_WAIT);

        await animationsEnded(await screen.findByRole("dialog", { name: "Command palette" }));
        await expect(entry).toBeVisible();
    },
};

/** The key with no chat waiting says so and goes nowhere. */
export const NextWaitingChatNone: Story = {
    // The plain chat list: nothing in it waits.
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()) } } },
    play: async ({ canvasElement }) => {
        await sidebar(canvasElement);
        await lunoraIdle();
        await userEvent.keyboard("{Control>}j{/Control}");

        const said = await screen.findByText("No chat needs you right now.", undefined, PAGE_WAIT);

        // The toast slides and fades in.
        await waitFor(() => expect(said).toBeVisible(), PAGE_WAIT);
    },
};

/** What the Review popover reads for the approval chat: two tool calls of one turn, the first with arguments long enough to scroll. */
const REVIEW_REQUESTS = {
    complete: true,
    requests: [
        {
            answerable: true,
            approvalId: "approval-notion",
            hidesText: false,
            input: JSON.stringify(
                {
                    content: Array.from({ length: 14 }, (_, index) => `Migration step ${String(index + 1)}: copy the invoices table and check its row counts`),
                    database: "Billing",
                    title: "Billing migration runbook",
                },
                null,
                2,
            ),
            server: "Notion",
            tool: "create_page",
        },
        {
            answerable: true,
            approvalId: "approval-files",
            hidesText: false,
            input: JSON.stringify({ path: "notes/migration.md" }, null, 2),
            server: null,
            tool: "write_file",
        },
    ],
    status: "ok",
} as ReturnOf<typeof api.chat.open_approvals.getOpenApprovals>;

// A name that ends in a visually hidden part is read with a space before it in the browser.
const REVIEW_DEPLOY = /^Review\s*,\s*Deploy the billing migration$/;
const UNDO_DEPLOY = /^Undo\s*,\s*Deploy the billing migration$/;

const reviewParameters = {
    msw: {
        handlers: {
            lunora: lunoraHandlers(
                ...userFixtures(),
                ...shellFixtures(),
                ...chatFixtures({ threads: WAITING_THREADS, waiting: WAITING_DETAILS }),
                lunora(api.chat.open_approvals.getOpenApprovals, REVIEW_REQUESTS),
            ),
        },
    },
};

/** The one row that waits for an approval offers Review; a row that waits for an answer to a question offers nothing of the kind. */
export const ReviewApprovalRow: Story = {
    parameters: reviewParameters,
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByRole("button", { name: REVIEW_DEPLOY }, PAGE_WAIT)).toBeEnabled();
        await expect(root.getAllByRole("button", { name: /^Review/ })).toHaveLength(1);
    },
};

/** Review opens the chat's open requests: each shows its tool, where it comes from and its arguments, with Approve and Deny for that one call. */
export const ReviewApprovalOpen: Story = {
    parameters: reviewParameters,
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await userEvent.click(await root.findByRole("button", { name: REVIEW_DEPLOY }, PAGE_WAIT));

        const dialog = within(await screen.findByRole("dialog", { name: "Review the open requests of this chat" }, PAGE_WAIT));

        await expect(await dialog.findByText('Allow "create_page" from Notion?', undefined, PAGE_WAIT)).toBeVisible();
        await expect(dialog.getByText('Allow "write_file"?')).toBeVisible();
        await expect(dialog.getByText("Your first answer continues the chat. After that, you may not be able to answer the other requests.")).toBeVisible();
        await expect(await dialog.findByRole("button", { name: "Approve create_page once" })).toBeEnabled();
        await expect(dialog.getByRole("button", { name: "Deny write_file" })).toBeEnabled();
        await expect(dialog.queryByRole("button", { name: /Always allow|Allow for/ })).toBeNull();
        await expect(dialog.getByRole("link", { name: "Open chat" })).toBeVisible();
    },
};

/** After Approve the answer waits: the row says so with an Undo, and nothing has been sent. */
export const ReviewApprovalWaiting: Story = {
    parameters: reviewParameters,
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await userEvent.click(await root.findByRole("button", { name: REVIEW_DEPLOY }, PAGE_WAIT));

        const dialog = within(await screen.findByRole("dialog", { name: "Review the open requests of this chat" }, PAGE_WAIT));

        await userEvent.click(await dialog.findByRole("button", { name: "Approve write_file once" }, PAGE_WAIT));

        // The row says it twice: a status for a screen reader and the text beside Undo.
        const saying = await root.findAllByText("Approving…");

        await expect(saying.length).toBeGreaterThan(0);
        await expect(await root.findByRole("button", { name: UNDO_DEPLOY })).toBeEnabled();
    },
};

const MIXED_PROJECT = {
    _creationTime: ago(20 * DAY),
    _id: "project_launch",
    createdAt: ago(20 * DAY),
    title: "Launch",
    updatedAt: ago(DAY),
    userId: "user-pro",
};

/** One row of each kind: a chat on the default model, another model, Auto, a project chat, and computer threads. */
const MIXED_THREADS = [
    THREADS.main,
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000031", model: "openai/gpt-5", title: "Compare vendor quotes" }),
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000032", autoModel: true, title: "Draft the board update" } as never),
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000033", lastViewedAt: ago(MINUTE), projectId: MIXED_PROJECT._id, title: "Pricing page copy" }),
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000034", lastViewedAt: ago(MINUTE), projectId: MIXED_PROJECT._id, title: "Launch retro notes" }),
    thread({
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000035",
        awaitingInput: "approval",
        lastReplyAt: ago(5 * MINUTE),
        projectId: MIXED_PROJECT._id,
        runner: "host",
        title: "Refactor the billing worker",
        updatedAt: ago(5 * MINUTE),
    }),
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000036", runner: "host", title: "Fix the flaky deploy script" }),
];

/**
 * A row tells threads apart instead of repeating the model: a model only when it is not the default, a project where the section does not
 * name it already (Needs you), "Runs on your computer" for a computer thread whose computer is not known, and nothing for a plain chat.
 */
export const MixedRows: Story = {
    parameters: {
        // axe: "nested-interactive" on the project section's sortable wrapper (a role="button" holding the section's own controls).
        // It is the section's, not the rows': no earlier story renders a project section. Sidebar a11y is tracked in #547.
        a11y: { test: "todo" },
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ threads: MIXED_THREADS }),
                    lunora(api.projects.functions.listProjects, () => pageOf([MIXED_PROJECT]) as never),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByText(/gpt-5/iu, undefined, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.getAllByText("Runs on your computer")).toHaveLength(2);
        // The section header and the needs-you row name the project; the rows inside its own section do not.
        await expect(root.getAllByText("Launch")).toHaveLength(2);
    },
};

const COMPUTERS = [
    { _id: "device_macbook", createdAt: ago(60 * DAY), name: "MacBook Pro", platform: "macos", toolNames: [], updateRequired: false },
    { _id: "device_nova", createdAt: ago(60 * DAY), name: "nova", platform: "linux", toolNames: [], transport: "ssh", updateRequired: false },
];

const onComputer = (hostDeviceId: string, hostAgentKey: string, hostAgentLabel: string) => {
    return { hostAgentKey, hostAgentLabel, hostDeviceId, runner: "host" as const };
};

/** Chats on two computers with four agents, one of them without a mark of its own, one on a computer that was removed since. */
const COMPUTER_THREADS = [
    THREADS.main,
    thread({
        ...onComputer("device_nova", "claude", "Claude Code"),
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000051",
        awaitingInput: "approval",
        lastReplyAt: ago(5 * MINUTE),
        projectId: MIXED_PROJECT._id,
        title: "Publish the package",
        updatedAt: ago(5 * MINUTE),
    }),
    thread({
        ...onComputer("device_macbook", "codex", "Codex"),
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000052",
        lastReplyAt: ago(MINUTE),
        projectId: MIXED_PROJECT._id,
        status: "running",
        title: "Compare what the agents changed",
        updatedAt: ago(MINUTE),
    }),
    thread({
        ...onComputer("device_macbook", "claude", "Claude Code"),
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000053",
        lastViewedAt: ago(MINUTE),
        projectId: MIXED_PROJECT._id,
        title: "Add tab shortcuts",
    }),
    thread({
        ...onComputer("device_nova", "opencode", "OpenCode"),
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000054",
        lastViewedAt: ago(MINUTE),
        title: "Tidy the deploy script",
    }),
    thread({
        ...onComputer("device_gone", "in-house", "In-house agent"),
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000055",
        lastViewedAt: ago(MINUTE),
        title: "Old build triage",
    }),
];

/** A chat that runs on a computer names it and shows its agent's mark. Its project stands above the title, only where the section does not name it. */
export const OnComputers: Story = {
    parameters: {
        // The project section's sortable wrapper, as in `MixedRows`.
        a11y: { test: "todo" },
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ threads: COMPUTER_THREADS }),
                    lunora(api.projects.functions.listProjects, () => pageOf([{ ...MIXED_PROJECT, color: "#2f6df2", icon: "rocket" }]) as never),
                    lunora(api.devices.functions.listDevices, COMPUTERS as never),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findAllByText("MacBook Pro", undefined, PAGE_WAIT)).toHaveLength(2);
        await expect(root.getAllByText("nova")).toHaveLength(2);
        await expect(root.getByText("Device removed")).toBeInTheDocument();
        await expect(root.getAllByText("Claude Code")).toHaveLength(2);
        // Above the two titles outside the project's section, and in the section's own header.
        await expect(root.getAllByText("Launch")).toHaveLength(3);
    },
};

/** Thirty threads: past fifteen rows the list renders virtually, and the taller cards must still be measured right. */
export const LongList: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        threads: [
                            THREADS.main,
                            ...Array.from({ length: 30 }, (_, index) =>
                                thread({
                                    _id: `0193c1b2-7d1e-7a3c-9f00-0000000001${String(index).padStart(2, "0")}`,
                                    lastReplyAt: ago((index + 2) * HOUR),
                                    title: `Research note ${String(index + 1)}`,
                                    updatedAt: ago((index + 2) * HOUR),
                                }),
                            ),
                        ],
                    }),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        const first = await root.findByRole("link", { name: "Research note 1" }, PAGE_WAIT);
        // The virtual list scrolls its own container: the last card is reached by scrolling it to the end.
        const scroller = first.closest<HTMLElement>("[data-sidebar='content']") ?? first.closest<HTMLElement>(".overflow-auto");

        scroller?.scrollTo({ top: scroller.scrollHeight });
        await expect(await root.findByRole("link", { name: "Research note 30" }, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** One thread that needs attention and belongs to the project, twelve more in the project's section, and six outside it. */
const LONG_PROJECT_THREADS = [
    THREADS.main,
    thread({
        _id: "0193c1b2-7d1e-7a3c-9f00-000000000200",
        awaitingInput: "approval",
        lastReplyAt: ago(5 * MINUTE),
        projectId: MIXED_PROJECT._id,
        title: "Deploy the billing migration",
        updatedAt: ago(5 * MINUTE),
    }),
    ...Array.from({ length: 12 }, (_, index) =>
        thread({
            _id: `0193c1b2-7d1e-7a3c-9f00-0000000002${String(index + 1).padStart(2, "0")}`,
            lastReplyAt: ago((index + 2) * HOUR),
            // Read: an unread one is listed under To review instead of its project.
            lastViewedAt: ago(MINUTE),
            projectId: MIXED_PROJECT._id,
            title: `Launch task ${String(index + 1)}`,
            updatedAt: ago((index + 2) * HOUR),
        }),
    ),
    ...Array.from({ length: 6 }, (_, index) =>
        thread({
            _id: `0193c1b2-7d1e-7a3c-9f00-0000000003${String(index + 1).padStart(2, "0")}`,
            lastReplyAt: ago((index + 20) * HOUR),
            title: `Research note ${String(index + 1)}`,
            updatedAt: ago((index + 20) * HOUR),
        }),
    ),
];

/**
 * A project section in the virtual list: past fifteen items its rows render apart from the section, and must still know it names
 * the project, so none repeats it. The one row outside the section (Needs you) does name it.
 */
export const LongListWithProject: Story = {
    parameters: {
        // axe: "nested-interactive" on the project section's sortable wrapper, as in MixedRows. Sidebar a11y is tracked in #547.
        a11y: { test: "todo" },
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ threads: LONG_PROJECT_THREADS }),
                    lunora(api.projects.functions.listProjects, () => pageOf([MIXED_PROJECT]) as never),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByRole("link", { name: "Launch task 1" }, PAGE_WAIT)).toBeInTheDocument();
        // The section's header and the needs-you row: none of the twelve rows inside the section says "Launch" again.
        await expect(root.getAllByText("Launch")).toHaveLength(2);
    },
};

/** `count` read chats, spread over Today, Last 7 days, Last month and Older (read, so none is listed under To review). */
const datedThreads = (count: number) =>
    Array.from({ length: count }, (_, index) => {
        const reply = ago(([2 * HOUR, 3 * DAY, 15 * DAY, 45 * DAY][index % 4] ?? HOUR) + index * MINUTE);

        return thread({
            _id: `0193c1b2-7d1e-7a3c-9f00-0000000004${String(index).padStart(2, "0")}`,
            createdAt: reply,
            lastReplyAt: reply,
            lastViewedAt: ago(MINUTE),
            title: `Dated chat ${String(index + 1)}`,
            updatedAt: reply,
        });
    });

const datedParameters = (count: number) => {
    const threads = datedThreads(count);

    return {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures({ thread: threads[0], threads })) } },
    };
};

/** A few chats in several date sections share one "Recent" heading, newest first: each row already says how old it is. */
export const ShortListInRecent: Story = {
    parameters: datedParameters(6),
    play: async ({ canvasElement }) => {
        const root = within(canvasElement);

        await root.findByRole("link", { name: "Dated chat 1" }, PAGE_WAIT);
        await expect(await root.findByRole("button", { name: /^Recent/ }, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.queryByRole("button", { name: /^(Today|Last 7 days|Last month|Older)/ })).not.toBeInTheDocument();
    },
};

/** Past ten chats the date sections come back, each with its own heading. */
export const LongListByDate: Story = {
    parameters: datedParameters(12),
    play: async ({ canvasElement }) => {
        const root = within(canvasElement);

        await root.findByRole("link", { name: "Dated chat 1" }, PAGE_WAIT);
        await expect(await root.findByRole("button", { name: /^Today/ }, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.getByRole("button", { name: /^Older/ })).toBeInTheDocument();
        await expect(root.queryByRole("button", { name: /^Recent/ })).not.toBeInTheDocument();
    },
};

/** Selection mode (from the filter menu's Select multiple chats, covered by the dock's tests): every card gets a checkbox. */
export const SelectionMode: Story = {
    beforeEach: () => {
        useThreadListUIStore.setState({ isSelectionMode: true });
    },
    play: async ({ canvasElement }) => {
        const root = within(canvasElement);

        // A selected list shows titles as text, not links: a row selects rather than opens.
        await root.findByText("Pricing page copy", undefined, PAGE_WAIT);
        await lunoraIdle();
        await waitFor(() => expect(root.getAllByRole("checkbox").length).toBeGreaterThan(3), PAGE_WAIT);
    },
};

/** Only active threads: Archived holds nothing, so its button shows no counter. */
export const DockZeroCounts: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()) } },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);
        const bar = await root.findByRole("group", { name: "Chat sections (shift-click to show several)" }, PAGE_WAIT);

        await expect(await within(bar).findByRole("button", { name: /^Archived, 0$/ }, PAGE_WAIT)).not.toHaveTextContent("0");
    },
};

/** A section with nothing in it says so (on a new chat: an open thread would stay in the list). */
export const EmptySection: Story = {
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/", route: ChatIndexRoute },
        ],
        url: "/chat",
    },
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures()) } },
    },
    play: async ({ canvasElement }) => {
        const bar = await within(canvasElement).findByRole("group", { name: "Chat sections (shift-click to show several)" }, PAGE_WAIT);

        await userEvent.click(await within(bar).findByRole("button", { name: /^Archived, 0$/ }, PAGE_WAIT));

        await expect(await within(canvasElement).findByText("No chats in this section", undefined, PAGE_WAIT)).toBeInTheDocument();
    },
};

/** On a phone the chat's own menu button counts the unread notifications too. */
export const PhoneUnreadCount: Story = {
    ...PHONE,
    play: async ({ canvas }) => {
        await expectInPage(await canvas.findByRole("button", { name: "Toggle chat list. Notifications, 1 unread" }, PAGE_WAIT));
    },
};

/** The thread's details as a raised panel beside the chat: tabs in a well, the summary and the system prompt below. */
export const DetailsPanel: Story = {
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await userEvent.click(await root.findByRole("button", { name: "Toggle chat details" }, PAGE_WAIT));
        await expect(await root.findByRole("tab", { name: "Chat" }, PAGE_WAIT)).toHaveAttribute("aria-selected", "true");
        await expect(root.getByText("Chat summary")).toBeVisible();
    },
};

/** What the context box reads for a thread: a linked pull request, a goal two rounds in, its project and the tokens it used. */
const contextFixtures = (options: { host?: boolean; summary?: string } = {}) => {
    const current = { ...THREADS.main, projectId: "project_q1", ...(options.host && { runner: "host" }), ...(options.summary && { summary: options.summary }) };

    return [
        ...userFixtures(),
        ...shellFixtures(),
        ...chatFixtures({ relationships: SIDEBAR_RELATIONSHIPS, thread: current as typeof THREADS.main, threads: SIDEBAR_THREADS }),
        lunora(api.source_control.pr_thread_attach.listForThread, [
            {
                baseBranch: "main",
                createdAt: ago(3 * HOUR),
                headBranch: "feat/launch-checklist",
                kind: "opened",
                number: 412,
                repository: "acme/launch",
                requestNoun: "pull request",
                threadId: THREAD_IDS.main,
                title: "Add the launch checklist and owners",
                url: "https://github.com/acme/launch/pull/412",
            },
        ]),
        lunora(api.source_control.issue_threads.listForThread, [
            { id: "issue_link_checklist" as Id<"threadIssueLinks">, reference: "acme/launch#398", url: "https://github.com/acme/launch/issues/398" },
        ]),
        lunora(api.chat.composite.getThreadPaneState, {
            childThreads: [],
            goal: {
                costMicrodollars: 180_000,
                createdAt: ago(2 * HOUR),
                goalId: "goal_launch",
                maxCostMicrodollars: 2_000_000,
                maxRounds: 5,
                round: 2,
                startMessageId: "message_goal",
                status: "active",
                text: "Every track has an owner and a due date in the checklist",
                verdicts: [],
            },
            relationship: null,
            title: current.title,
        } as never),
        lunora(api.projects.functions.getProject, {
            _creationTime: ago(20 * DAY),
            _id: "project_q1",
            createdAt: ago(20 * DAY),
            title: "Q1 Launch",
            updatedAt: ago(DAY),
            userId: "user-pro",
        } as never),
        lunora(api.acp.functions.getHostSession, {
            _id: "acp_session_1",
            agentKey: "claude-code",
            agentLabel: "Claude Code",
            createdAt: ago(HOUR),
            deviceId: "device_nova",
            folderLabel: "~/Projects/launch",
            liveStreamId: "stream_live",
            status: "busy",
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
    ];
};

/**
 * Puts the details panel open or closed. The app keeps its state between visits, so a story sets it rather than toggles it:
 * a toggle would close a panel an earlier story left open.
 */
const setDetailsPanel = async (canvasElement: HTMLElement, open: boolean) => {
    const root = await sidebar(canvasElement);
    const toggle = await root.findByRole("button", { name: "Toggle chat details" }, PAGE_WAIT);
    // The sidebar marks its state on its root; no role carries it.
    const isOpen = () => canvasElement.querySelector<HTMLElement>(":scope [data-sidebar-right-wrapper] [data-state]")?.dataset["state"] === "expanded";

    if (isOpen() !== open) {
        await userEvent.click(toggle);
    }

    await waitFor(() => expect(isOpen()).toBe(open));

    return root;
};

/** Opens the details panel and waits for the context box. */
const openContext = async (canvasElement: HTMLElement) => {
    const root = await setDetailsPanel(canvasElement, true);

    return await root.findByRole("region", { name: "Context" }, PAGE_WAIT);
};

/** A chat thread's context: its linked pull request and issue, the goal two rounds in, the model, the permission mode, its project and tokens. */
export const ContextBox: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...contextFixtures()) } },
    },
    play: async ({ canvasElement }) => {
        const root = within(canvasElement);
        const box = within(await openContext(canvasElement));

        await expect(await box.findByText("Every track has an owner and a due date in the checklist", undefined, PAGE_WAIT)).toBeVisible();
        await expect(await box.findByText("Q1 Launch", undefined, PAGE_WAIT)).toBeVisible();
        // The box lists the pull request, so the header leaves it out: it shows once on the page.
        await expect(await box.findByText(/acme\/launch#412/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(root.getAllByText(/acme\/launch#412/u)).toHaveLength(1);
        await expect(await box.findByRole("link", { name: "Open the issue acme/launch#398 in a new tab" }, PAGE_WAIT)).toBeVisible();
        await expect(box.getByRole("button", { name: "Remove the issue acme/launch#398" })).toBeVisible();
        // Nothing to read yet: the summary is one row with its action, and the settings follow under their own heading.
        await expect(root.queryByText('No summary available. Click "Generate" to create one.')).toBeNull();
        await expect(root.getByRole("button", { name: "Generate" })).toBeVisible();
        await expect(root.getByRole("heading", { name: "Chat settings" })).toBeVisible();
    },
};

/** A chat with a summary: the full block, with its action to write it again, above the settings. */
export const ContextBoxWithSummary: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...contextFixtures({
                        summary: "A six-week launch plan: scope the checklist, build one track per engineer, then harden and roll out in stages.",
                    }),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = within(canvasElement);

        await openContext(canvasElement);
        await expect(await root.findByText(/A six-week launch plan/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(root.getByRole("heading", { name: "Chat summary" })).toBeVisible();
        await expect(root.getByRole("heading", { name: "Chat settings" })).toBeVisible();
    },
};

/** The details panel closed: the context box is not there, so the header keeps the thread's pull requests and the Link entry. */
export const PullRequestsInHeaderWhilePanelClosed: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...contextFixtures()) } },
    },
    play: async ({ canvasElement }) => {
        await setDetailsPanel(canvasElement, false);

        // The closed panel keeps its box in the page, so the header is looked at on its own: it is where the pull requests show now.
        // The window's top bar is a `<header>` too and comes first in the page; the chat panel's own row is the one without `data-shell-bar`.
        const header = await waitFor(() => {
            const element = canvasElement.querySelector<HTMLElement>("header:not([data-shell-bar])");

            expect(element).not.toBeNull();

            return element as HTMLElement;
        }, PAGE_WAIT);

        await expect(await within(header).findByText(/acme\/launch#412/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(within(header).getByRole("button", { name: "Link pull request" })).toBeInTheDocument();
    },
};

/** A chat that runs on a paired computer: the computer, its folder and the coding agent, which is working. */
export const ContextBoxOnComputer: Story = {
    parameters: {
        // Axe checks the box. The computer thread's composer gives its textarea role="combobox", which axe rejects; that is the
        // composer's, it predates the box, and this is the first story with a computer thread.
        a11y: { context: { include: ['[data-slot="thread-context"]'] } },
        msw: { handlers: { lunora: lunoraHandlers(...contextFixtures({ host: true })) } },
    },
    play: async ({ canvasElement }) => {
        const box = within(await openContext(canvasElement));

        await expect(await box.findByText("nova", undefined, PAGE_WAIT)).toBeVisible();
        await expect(box.getByText("~/Projects/launch")).toBeVisible();
    },
};

/** The computer chat of {@link ContextBoxOnComputer}, with an agent that tells of the agents it starts itself. */
const helperFixtures = (state: "done" | "running") => [
    ...contextFixtures({ host: true }),
    lunora(api.acp.handoff.getHandoffWork, null),
    lunora(api.acp.functions.getThreadCapabilities, null),
    lunora(api.acp.secret_requests.getHostSecretRequest, null),
    lunora(api.acp.functions.getHostSession, {
        _id: "acp_session_1",
        agentKey: "claude-code",
        agentLabel: "Claude Code",
        capabilities: { groups: { subagents: { ownChildren: { degradation: "none", supported: true } } }, reportedAt: 1, version: 1 },
        createdAt: ago(HOUR),
        deviceId: "device_nova",
        folderLabel: "~/Projects/launch",
        ...(state === "running" && { liveStreamId: "stream_live" }),
        status: state === "running" ? "busy" : "idle",
        threadId: THREAD_IDS.main,
    } as never),
    ...(state === "running"
        ? [
              lunora(api.chat.streaming.getStreamBody, {
                  hostActivity: {
                      helpers: {
                          rows: [
                              { id: "a", status: "running", title: "Check the currencies against the payment provider" },
                              { durationMs: 21_000, id: "b", status: "done", title: "Find unused helpers" },
                          ],
                          running: 1,
                          total: 2,
                      },
                      tools: [],
                  },
                  reasoning: "",
                  status: "streaming",
                  text: "",
              } as never),
          ]
        : [
              lunora(api.chat.functions.getThreadUIMessages, () =>
                  pageOf([
                      userMessage("Round invoices once, at the end, and check every currency.", 0),
                      assistantMessage("Totals are rounded once, at the end.", 1, {
                          hostHelpers: {
                              done: 1,
                              failed: 1,
                              stopped: 0,
                              times: [
                                  { durationMs: 58_000, result: "done" },
                                  { durationMs: 21_000, result: "failed" },
                              ],
                              unfinished: 0,
                          },
                      }),
                  ]),
              ),
          ]),
];

const helperStory = (state: "done" | "running", expected: string[]): Story => {
    return {
        parameters: {
            // As `ContextBoxOnComputer`: axe checks the box alone.
            a11y: { context: { include: ['[data-slot="thread-context"]'] } },
            msw: { handlers: { lunora: lunoraHandlers(...helperFixtures(state)) } },
        },
        play: async ({ canvasElement }) => {
            const box = within(await openContext(canvasElement));

            for (const text of expected) {
                await expect(await box.findByText(text, undefined, PAGE_WAIT)).toBeVisible();
            }
        },
    };
};

/** While the turn runs, each agent it started is named with its state, the running ones first. */
export const ContextBoxHelpersRunning: Story = helperStory("running", ["Helper agents · 1 running", "Running", "Done, 21 sec"]);

/** Afterwards: how many, how they came out and how long they ran, with no name. */
export const ContextBoxHelpersDone: Story = helperStory("done", ["2 helpers · 1 done, 1 failed", "Done, 58 sec", "Failed, 21 sec"]);

/** Chats shared with teammates: the shared icon and up to two faces with a "+n" beside the time; the rest of the list shows none. */
const SHARED_IDS = {
    crowd: "0193c1b2-7d1e-7a3c-9f00-000000000041",
    pair: "0193c1b2-7d1e-7a3c-9f00-000000000042",
    solo: "0193c1b2-7d1e-7a3c-9f00-000000000043",
    stale: "0193c1b2-7d1e-7a3c-9f00-000000000044",
} as const;

const SHARED_THREADS = [
    thread({ _id: SHARED_IDS.solo, lastReplyAt: ago(12 * MINUTE), title: "Review the pricing page with Ada" }),
    thread({ _id: SHARED_IDS.pair, lastReplyAt: ago(3 * HOUR), title: "Quarterly planning with the team" }),
    thread({
        _id: SHARED_IDS.crowd,
        lastReplyAt: ago(2 * DAY),
        title: "A shared thread whose title is long enough to be cut before it reaches the faces on the right",
    }),
    // Created long ago, replied to an hour ago: it sits under Today, not under Older.
    thread({ _id: SHARED_IDS.stale, createdAt: ago(60 * DAY), lastReplyAt: ago(HOUR), title: "Old chat, active again" }),
    thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000045", lastReplyAt: ago(5 * HOUR), title: "Private notes" }),
];

const SHARED_PARTICIPANTS: NonNullable<NonNullable<Parameters<typeof chatFixtures>[0]>["participants"]> = [
    { coverage: "complete", count: 1, people: [{ name: "Ada Lovelace", userId: "user-ada" }], threadId: SHARED_IDS.solo },
    {
        count: 2,
        coverage: "complete",
        people: [
            { name: "Sam Rivera", userId: "user-sam" },
            { name: "Grace Hopper", userId: "user-grace" },
        ],
        threadId: SHARED_IDS.pair,
    },
    {
        count: 14,
        coverage: "complete",
        people: [
            { image: "/favicon.ico", name: "Ada Lovelace", userId: "user-ada" },
            { name: "Sam Rivera", userId: "user-sam" },
            { name: "Grace Hopper", userId: "user-grace" },
        ],
        threadId: SHARED_IDS.crowd,
    },
    { coverage: "incomplete", count: 1, people: [{ name: "Grace Hopper", userId: "user-grace" }], threadId: SHARED_IDS.stale },
];

export const SharedChats: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ participants: SHARED_PARTICIPANTS, thread: SHARED_THREADS[0], threads: SHARED_THREADS }),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = within(canvasElement);

        await root.findByRole("link", { name: "Review the pricing page with Ada" }, PAGE_WAIT);
        await lunoraIdle();

        await expect(await root.findByRole("img", { name: "Shared with Ada Lovelace" }, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.getByRole("img", { name: "Shared with Sam Rivera and Grace Hopper" })).toBeInTheDocument();
        await expect(root.getByRole("img", { name: "Shared with Ada Lovelace, Sam Rivera, Grace Hopper, and 11 more" })).toHaveTextContent("+12");
        // Only the shared chats carry the mark.
        await expect(root.getAllByRole("img", { name: /^Shared with/ })).toHaveLength(4);
        // Not every grant was read: the known names, and that there are more.
        await expect(root.getByRole("img", { name: "Shared with Grace Hopper and more people" })).toBeInTheDocument();
        // The names are in the title's tooltip, which hover and keyboard focus reach (the mark itself gives way to the row's actions).
        await userEvent.hover(root.getByRole("link", { name: "Quarterly planning with the team" }));
        // The hidden description beside the title and the tooltip both carry it.
        const carriers = await within(document.body).findAllByText("Shared with Sam Rivera and Grace Hopper", undefined, PAGE_WAIT);

        await expect(carriers.length).toBeGreaterThan(1);
        // The chat created long ago is dated by its reply an hour ago, so no section holds it as Older.
        await expect(root.queryByText("Older")).not.toBeInTheDocument();
    },
};

const COLLECTION_IDS = { empty: "0193c1b2-7d1e-7a3c-9f00-0000000000c2", release: "0193c1b2-7d1e-7a3c-9f00-0000000000c1" } as const;

const COLLECTIONS = [
    { _id: COLLECTION_IDS.release, color: "blue", createdAt: ago(5 * DAY), icon: "rocket", name: "Release", tinted: true, updatedAt: ago(DAY) },
    { _id: COLLECTION_IDS.empty, color: "violet", createdAt: ago(4 * DAY), name: "Later", updatedAt: ago(4 * DAY) },
] as ReturnOf<typeof api.chat.composite.getThreadListData>["threadCollections"];

/** Chats of different projects filed in one collection, one of them waiting for an approval. */
const COLLECTED_THREADS = SIDEBAR_THREADS.map((item) =>
    ([SIDEBAR_IDS.needsYou, SIDEBAR_IDS.working, THREAD_IDS.recent] as string[]).includes(item._id) ? { ...item, collectionId: COLLECTION_IDS.release } : item,
);

/** A collection shows its chats once, with the most urgent state in its header; a collection with no chats still takes drops. */
export const Collections: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({ collections: COLLECTIONS, relationships: SIDEBAR_RELATIONSHIPS, threads: COLLECTED_THREADS }),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        // One chat waits for an approval, which outranks the one that is working: the header says so without opening the collection.
        await expect(await root.findByRole("button", { name: /^Release\s*,\s*Needs you, 1 waiting\s*,\s*3$/u }, PAGE_WAIT)).toBeInTheDocument();
        await expect(await root.findByRole("button", { name: /^Later\s*,\s*0$/u }, PAGE_WAIT)).toBeInTheDocument();
        // Filed once: the chats are in the collection, not also in Needs you, Working or a date section.
        await expect(root.getAllByRole("link", { name: "Deploy the billing migration" })).toHaveLength(1);
        await expect(root.getAllByRole("link", { name: "Draft the launch email sequence" })).toHaveLength(1);
        await expect(root.queryByRole("button", { name: /^Needs you,/u })).not.toBeInTheDocument();
    },
};

/** Past 15 rows the list is virtualized: the collection's header and its chats still show once, and its header still takes drops. */
export const CollectionInALongList: Story = {
    parameters: {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...shellFixtures(),
                    ...chatFixtures({
                        collections: COLLECTIONS,
                        relationships: SIDEBAR_RELATIONSHIPS,
                        threads: [
                            ...COLLECTED_THREADS,
                            ...Array.from({ length: 20 }, (_, index) =>
                                thread({
                                    _id: `0193c1b2-7d1e-7a3c-9f00-0000000001${String(index).padStart(2, "0")}`,
                                    lastReplyAt: ago((index + 2) * HOUR),
                                    title: `Spare chat ${String(index + 1)}`,
                                }),
                            ),
                        ],
                    }),
                ),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const root = await sidebar(canvasElement);

        await expect(await root.findByRole("button", { name: /^Release\s*,\s*Needs you, 1 waiting\s*,\s*3$/u }, PAGE_WAIT)).toBeInTheDocument();
        await expect(root.getAllByRole("link", { name: "Deploy the billing migration" })).toHaveLength(1);
        await expect(await root.findByRole("button", { name: /^Later\s*,\s*0$/u }, PAGE_WAIT)).toBeInTheDocument();
    },
};
