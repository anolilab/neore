import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import { Route as ThreadRoute } from "@/routes/(chat)/chat/$threadId";
import { Route as ChatLayoutRoute } from "@/routes/(chat)/route";
import { ago, DAY, HOUR } from "@/storybook/clock";
import { chatFixtures, pageOf, thread, THREAD_IDS, THREADS } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

const PAGE_WAIT = { timeout: 15_000 } as const;

const PROJECT = { _creationTime: ago(9 * DAY), _id: "project_marketing", createdAt: ago(9 * DAY), title: "Marketing", userId: "user_pro" };
const EMAIL = thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000061", lastReplyAt: ago(3 * HOUR), title: "Launch email draft", updatedAt: ago(3 * HOUR) });
const OLD = thread({
    _id: "0193c1b2-7d1e-7a3c-9f00-000000000063",
    lastReplyAt: ago(40 * DAY),
    status: "archived",
    title: "Last year's launch",
    updatedAt: ago(40 * DAY),
});
const PRICING = thread({ _id: "0193c1b2-7d1e-7a3c-9f00-000000000062", lastReplyAt: ago(2 * DAY), title: "Pricing page copy", updatedAt: ago(2 * DAY) });

const message = (id: string, text: string) => {
    return { _creationTime: ago(DAY), _id: id, order: 1, stepOrder: 0, text, threadId: PRICING._id };
};

const FOUND_MESSAGES = [
    {
        ...PRICING,
        relevantMessages: [
            message("found_1", "Hold the new prices back until the launch, then switch both pages at once."),
            message("found_2", "The launch banner links to the old price table."),
            message("found_3", "After the launch we can drop the yearly discount."),
            message("found_4", "Prices in the launch email and on the page have to match."),
        ],
    },
    { ...THREADS.main, relevantMessages: [message("found_5", "Freeze the feature list and write the launch checklist.")] },
];

const fixtures = ({ chats, messages, projects = [] }: { chats: unknown[]; messages: unknown[]; projects?: unknown[] }) =>
    lunoraHandlers(
        ...userFixtures(),
        ...shellFixtures(),
        ...chatFixtures({ threads: [THREADS.main, EMAIL, PRICING, OLD, THREADS.recent, THREADS.older] }),
        lunora(api.projects.functions.listProjects, () => pageOf(projects as never[]) as never),
        lunora(api.chat.functions.searchThreads, () => pageOf(chats as never[]) as unknown as ReturnOf<typeof api.chat.functions.searchThreads>),
        lunora(api.chat.functions.searchMessages, () => pageOf(messages as never[]) as unknown as ReturnOf<typeof api.chat.functions.searchMessages>),
    );

const isPhone = (): boolean => globalThis.matchMedia("(max-width: 767px)").matches;

/** Opens the search the way each screen does, and gives its field back: the top bar's, or the one of the phone's search screen. */
const openSearch = async (canvasElement: HTMLElement): Promise<HTMLElement> => {
    const page = within(canvasElement.ownerDocument.body);

    if (isPhone()) {
        const toggles = await page.findAllByRole("button", { name: "Toggle Sidebar" }, PAGE_WAIT);

        await userEvent.click(toggles[0] as HTMLElement);
        await userEvent.click(await page.findByRole("button", { name: "Search" }, PAGE_WAIT));
    }

    return await page.findByRole("combobox", { name: "Search chats and messages" }, PAGE_WAIT);
};

/**
 * One search for chats and messages. On a computer the results lie over the chat, which stays as it was underneath; on a phone the search has a
 * screen of its own.
 */
const meta = {
    args: {
        levels: [
            { id: "/(chat)", route: ChatLayoutRoute },
            { path: "chat/$threadId", route: ThreadRoute },
        ],
        url: `/chat/${THREAD_IDS.main}`,
    },
    beforeEach: () => {
        useThreadListUIStore.setState({ isSearchOpen: false, isSelectionMode: false, searchQuery: "", sectionFilter: ["active"] });
        localStorage.removeItem("neore-recent-searches:user_pro");

        return () => {
            useThreadListUIStore.setState({ isSearchOpen: false, searchQuery: "" });
        };
    },
    component: StoryPage,
    parameters: {
        layout: "fullscreen",
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: fixtures({ chats: [THREADS.main, EMAIL, OLD], messages: FOUND_MESSAGES }),
            },
        },
    },
    title: "Pages/Chat search",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Typed: chats found by title first, then what was said in the chats, with a filter that counts both. */
export const Found: Story = {
    play: async ({ canvasElement }) => {
        const page = within(canvasElement.ownerDocument.body);

        await userEvent.type(await openSearch(canvasElement), "launch");
        await expect(await page.findByRole("heading", { name: "Chats" }, PAGE_WAIT)).toBeVisible();
        await expect(await page.findByRole("button", { name: /^All\s*8$/ }, PAGE_WAIT)).toHaveAttribute("aria-pressed", "true");
        await expect(page.getByRole("button", { name: /^Messages\s*5$/ })).toBeVisible();
        await expect(page.getByRole("link", { name: /Hold the new prices back/ })).toBeVisible();
        await expect(page.getByRole("button", { name: "Show 1 more match" })).toBeVisible();
    },
};

/** From the keyboard: down from the field and through the results one by one, up and out again, and Escape twice to clear the search. */
export const FromTheKeyboard: Story = {
    play: async (context) => {
        await Found.play?.(context);
        const page = within(context.canvasElement.ownerDocument.body);
        const field = page.getByRole("combobox", { name: "Search chats and messages" });
        const results = page.getAllByRole("link").filter((link) => Object.hasOwn(link.dataset, "searchResult"));

        await userEvent.click(field);
        await userEvent.keyboard("{ArrowDown}");
        await waitFor(() => expect(results[0]).toHaveFocus());
        await userEvent.keyboard("{ArrowDown}");
        await expect(results[1]).toHaveFocus();
        await userEvent.keyboard("{ArrowUp}{ArrowUp}");
        await expect(field).toHaveFocus();

        if (isPhone()) {
            return;
        }

        await userEvent.keyboard("{Enter}");
        await waitFor(() => expect(results[0]).toHaveFocus());
        await userEvent.keyboard("{Escape}");
        await expect(field).toHaveFocus();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(page.queryByRole("region", { name: "Search results" })).not.toBeInTheDocument());
        await expect(field).toHaveValue("");
    },
};

/** The filter narrows what was found, and shows no other part. */
export const OnlyMessages: Story = {
    play: async (context) => {
        await Found.play?.(context);
        const page = within(context.canvasElement.ownerDocument.body);

        await userEvent.click(page.getByRole("button", { name: /^Messages\s*5$/ }));
        // The heading over the chats, as the list beside the results names the same chats.
        await waitFor(() => expect(page.queryByRole("heading", { name: "Chats" })).not.toBeInTheDocument());
        await expect(page.getByRole("link", { name: /Hold the new prices back/ })).toBeVisible();
    },
};

/** Clearing the field brings the person back to the chat as they left it, with the text they had not sent. */
export const ClearedAgain: Story = {
    play: async ({ canvasElement }) => {
        if (isPhone()) {
            return;
        }

        const page = within(canvasElement.ownerDocument.body);
        const composer = await page.findByRole("textbox", { name: /message/i }, PAGE_WAIT);

        await userEvent.click(composer);
        await userEvent.keyboard("An unsent thought");
        const field = await openSearch(canvasElement);

        await userEvent.click(field);
        await userEvent.type(field, "launch");
        await expect(await page.findByRole("region", { name: "Search results" }, PAGE_WAIT)).toBeVisible();
        await expect(composer.closest("[inert]")).not.toBeNull();

        await userEvent.click(field);
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(page.queryByRole("region", { name: "Search results" })).not.toBeInTheDocument());
        await expect(field).toHaveValue("");
        await expect(composer).toHaveTextContent("An unsent thought");
        await waitFor(() => expect(composer).toHaveFocus());
    },
};

/** Nothing typed yet. A phone offers the last chats here; a computer has them in the list beside the field. */
export const BeforeTyping: Story = {
    play: async ({ canvasElement }) => {
        const page = within(canvasElement.ownerDocument.body);

        await openSearch(canvasElement);
        // Asked for again: the page can draw the field anew while it loads.
        await waitFor(() => expect(page.getByRole("combobox", { name: "Search chats and messages" })).toBeVisible(), PAGE_WAIT);

        if (isPhone()) {
            await expect(await page.findByRole("heading", { name: "Recent chats" }, PAGE_WAIT)).toBeVisible();
        }
    },
};

/** A chat in a project says which. */
export const InAProject: Story = {
    parameters: {
        // axe: "nested-interactive" on the list's project section, not on the search (#547), as in `Pages/Chat sidebar`'s `MixedRows`.
        a11y: { test: "todo" },
        msw: { handlers: { lunora: fixtures({ chats: [{ ...THREADS.main, projectId: PROJECT._id }], messages: [], projects: [PROJECT] }) } },
    },
    play: async ({ canvasElement }) => {
        const page = within(canvasElement.ownerDocument.body);

        await userEvent.type(await openSearch(canvasElement), "launch");
        await expect(await page.findByRole("link", { name: /Plan the Q1 product launch.*Marketing/ }, PAGE_WAIT)).toBeVisible();
    },
};

export const NothingFound: Story = {
    parameters: { msw: { handlers: { lunora: fixtures({ chats: [], messages: [] }) } } },
    play: async ({ canvasElement }) => {
        const page = within(canvasElement.ownerDocument.body);

        await userEvent.type(await openSearch(canvasElement), "zeppelin");
        await expect(await page.findByText("Nothing found for “zeppelin”.", undefined, PAGE_WAIT)).toBeVisible();
    },
};
