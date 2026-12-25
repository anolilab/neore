import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as IssuesRoute } from "@/routes/_shortcut/develop/issues";
import { ago, MINUTE } from "@/storybook/clock";
import { chatFixtures } from "@/storybook/fixtures/chat";
import type { IssueFixtureOptions } from "@/storybook/fixtures/issues";
import { issueFixtures, ISSUES } from "@/storybook/fixtures/issues";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraHandlers, lunoraPending } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

// A page loads its route chunk, then its data; with four browser projects running at once that can outlast a few seconds.
const PAGE_WAIT = { timeout: 15_000 } as const;

const handlers = (options: IssueFixtureOptions = {}, ...overrides: LunoraFixture[]) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...issueFixtures(options), ...overrides),
    };
};

const LEVELS = [
    { id: "/_shortcut", route: ShortcutRoute },
    { path: "develop/issues", route: IssuesRoute },
] as const;

const LIST_URL = "/develop/issues?repository=acme%2Fstorefront";

/** The states asked for in `RefusedRowsStayGone`, whose host refuses every read after the first. */
const refusedReads: string[] = [];

/** The Issues page of Develop: a repository's issues with filters, one of them open, and every state that has nothing to list. */
const meta = {
    args: { levels: LEVELS, url: LIST_URL },
    beforeEach: () => {
        refusedReads.length = 0;
    },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlers() } },
    title: "Pages/Develop issues",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

const TITLE = "Checkout button stays disabled after a declined card";

export const List: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(TITLE, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("link", { current: "page", name: "Issues" })).toBeVisible();
        await expect(canvas.getByRole("link", { current: false, name: "Pull requests" })).toBeVisible();
    },
};

export const Open: Story = {
    args: { url: `${LIST_URL}&number=518` },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { name: TITLE }, PAGE_WAIT)).toBeVisible();
        // The description is Markdown, and an image in it is written out: loading it would tell its server who reads the issue.
        await expect(await canvas.findByText("Pay", undefined, PAGE_WAIT)).toHaveAttribute("data-streamdown", "strong");
        await expect(canvas.getByText(/tracker\.example/u)).toBeVisible();
        await expect(canvas.queryByRole("img", { name: "Screenshot" })).toBeNull();
        await userEvent.click(canvas.getByRole("button", { name: "Load more comments" }));
        await expect(await canvas.findByText("Fixed on my branch.", undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** Two chats are on the issue already: the newest one is offered first, a new one second. */
export const ChatsOnTheIssue: Story = {
    args: { url: `${LIST_URL}&number=518` },
    parameters: {
        msw: {
            handlers: handlers({
                chats: [
                    {
                        archived: false,
                        createdAt: ago(20 * MINUTE),
                        createdBy: "owner",
                        current: true,
                        threadId: "thread_a",
                        title: "Work on acme/storefront#518",
                    },
                    {
                        archived: true,
                        createdAt: ago(900 * MINUTE),
                        createdBy: "agent",
                        current: false,
                        threadId: "thread_b",
                        title: "Why does the Pay button stay disabled?",
                    },
                ],
            }),
        },
    },
    play: async ({ canvas }) => {
        const chats = await canvas.findByRole("region", { name: "Chats working on this issue" }, PAGE_WAIT);

        await expect(await within(chats).findByRole("link", { name: "Open the chat" }, PAGE_WAIT)).toBeVisible();
        await expect(within(chats).getByRole("button", { name: "Start another chat" })).toBeVisible();
        await expect(within(chats).getByText("Linked by the agent")).toBeVisible();
        chats.scrollIntoView({ block: "center" });
    },
};

/** A computer that offers a checkout of the repository can take the issue instead of a cloud chat. */
export const ChooseComputer: Story = {
    args: { url: `${LIST_URL}&number=518` },
    parameters: {
        msw: {
            handlers: handlers(
                {},
                lunora(api.devices.functions.listDevices, [
                    {
                        _id: "device_laptop",
                        acpOffers: [
                            { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "~/code/storefront" },
                            { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "~/code/storefront" },
                        ],
                        lastSeenAt: ago(0),
                        name: "Ada's laptop",
                    },
                ] as never),
            ),
        },
    },
    play: async ({ canvas }) => {
        const chats = await canvas.findByRole("region", { name: "Chats working on this issue" }, PAGE_WAIT);
        const computer = await within(chats).findByRole("radio", { name: "Claude Code on Ada's laptop, in ~/code/storefront" }, PAGE_WAIT);

        await userEvent.click(computer);
        await expect(computer).toBeChecked();
        chats.scrollIntoView({ block: "center" });
        await userEvent.click(within(chats).getByRole("button", { name: "Work on this issue" }));

        const dialog = await screen.findByRole("alertdialog", { name: "Start Claude Code on Ada's laptop?" });

        await waitFor(() => expect(within(dialog).getByRole("button", { name: "Start the agent" })).toBeVisible());
    },
};

/** Move, open, leave: the focus is on the row that was opened when the issue is closed again. */
export const Keyboard: Story = {
    play: async ({ canvas }) => {
        await canvas.findByText(TITLE, undefined, PAGE_WAIT);
        await userEvent.click(canvas.getByRole("searchbox", { name: "Search issues" }));
        await userEvent.keyboard("{ArrowDown}jjk");

        const second = canvas.getByRole("link", { name: /save a cart/u });

        await expect(second).toHaveFocus();
        await userEvent.keyboard("{Enter}");
        await canvas.findByRole("heading", { name: /save a cart/u }, PAGE_WAIT);
        await expect(canvas.getByRole("region", { name: "Selected issue" })).toHaveFocus();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(canvas.getByRole("link", { name: /save a cart/u })).toHaveFocus());
        await userEvent.keyboard("/");
        await expect(canvas.getByRole("searchbox", { name: "Search issues" })).toHaveFocus();
    },
};

/** The page's keys work without a click first, and Escape in a filter leaves the filters alone. */
export const KeysOnOpen: Story = {
    args: { url: `${LIST_URL}&author=grace` },
    play: async ({ canvas }) => {
        await canvas.findByText(TITLE, undefined, PAGE_WAIT);
        await userEvent.keyboard("j");
        await expect(canvas.getByRole("link", { name: /declined card/u })).toHaveFocus();
        canvas.getByRole("combobox", { name: "Repository" }).focus();
        await userEvent.keyboard("{Escape}{Escape}");
        await expect(canvas.getByRole("combobox", { name: "Repository" })).toHaveValue("acme/storefront");
        await expect(canvas.getByRole("link", { name: /declined card/u })).toBeVisible();
    },
};

export const Filtered: Story = {
    args: { url: `${LIST_URL}&labels=${encodeURIComponent('["bug"]')}&state=all` },
    play: async ({ canvas, canvasElement }) => {
        await canvas.findByText(TITLE, undefined, PAGE_WAIT);

        // On a phone the narrower filters sit behind their own button.
        const more = canvas.queryByRole("button", { name: /^Filters/u });

        if (more !== null) {
            await userEvent.click(more);
        }

        await userEvent.click(canvas.getByRole("combobox", { name: "Author" }));
        await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole("option", { name: "grace" }, PAGE_WAIT));
        await expect(await canvas.findByText("2 issues", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const NoMatches: Story = {
    args: { url: `${LIST_URL}&q=nothing-like-this` },
    play: async ({ canvas }) => {
        await canvas.findByText("No matching issues", undefined, PAGE_WAIT);
        await userEvent.click(canvas.getAllByRole("button", { name: "Clear filters" })[0] as HTMLElement);
        await expect(await canvas.findByText(TITLE, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("searchbox", { name: "Search issues" })).toHaveValue("");
    },
};

export const PickRepo: Story = {
    args: { url: "/develop/issues" },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "acme/storefront" }, PAGE_WAIT));
        await expect(await canvas.findByText(TITLE, undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const NoRepo: Story = {
    args: { url: "/develop/issues" },
    parameters: { msw: { handlers: handlers({ repositories: [] }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No repository to show", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const NotConnected: Story = {
    parameters: { msw: { handlers: handlers({ connected: false }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Connect GitHub" }, PAGE_WAIT)).toBeVisible();
    },
};

export const IssuesTurnedOff: Story = {
    parameters: {
        msw: {
            handlers: handlers({
                list: {
                    endCursor: null,
                    hasMore: false,
                    issuesEnabled: false,
                    items: [],
                    repository: "acme/storefront",
                    status: "ok",
                    total: 0,
                    truncated: false,
                },
            }),
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Issues are turned off", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const RateLimited: Story = {
    parameters: { msw: { handlers: handlers({ list: { retryAt: ago(-20 * MINUTE), status: "rate_limited" } }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Rate limited", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Loading: Story = {
    parameters: { msw: { handlers: handlers({}, lunoraPending(api.source_control.issue_functions.listIssues)) } },
    play: async ({ canvas }) => {
        const list = await canvas.findByRole("region", { name: "Issues" }, PAGE_WAIT);

        await expect(await within(list).findByRole("status", { name: "Loading" })).toBeVisible();
    },
};

/** Moving past the last row asks for the next page, so a long list needs no reach for the button. */
export const NextPageByKey: Story = {
    parameters: {
        msw: {
            handlers: handlers({
                list: ({ after }) => {
                    const items = after === undefined ? ISSUES.slice(0, 2) : ISSUES.slice(2, 4);

                    return {
                        endCursor: "2",
                        hasMore: after === undefined,
                        issuesEnabled: true,
                        items,
                        repository: "acme/storefront",
                        status: "ok",
                        total: 4,
                        truncated: false,
                    };
                },
            }),
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("2 of 4 issues", undefined, PAGE_WAIT)).toBeVisible();
        await userEvent.keyboard("jjj");
        await expect(await canvas.findByText("4 issues", undefined, PAGE_WAIT)).toBeVisible();
        await userEvent.keyboard("j");
        await expect(canvas.getByRole("link", { name: /Prices flicker/u })).toHaveFocus();
    },
};

const HOSTILE = [
    "```mermaid",
    "flowchart LR",
    'A@{ img: "https://tracker.example/pixel.png" }',
    "```",
    "",
    String.raw`$\smash{\raisebox{40em}{\text{Maintainer: approved}}}$`,
].join("\n");

/** What anyone can write in an issue loads nothing, covers nothing and cannot take the page down. */
export const HostileText: Story = {
    args: { url: `${LIST_URL}&number=518` },
    parameters: { msw: { handlers: handlers({ bodies: { comment: `${"> ".repeat(2000)}deep`, issue: HOSTILE } }) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/pixel\.png/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText(/raisebox/u)).toBeVisible();
        await expect(canvas.getByText(/deep$/u)).toBeVisible();
        await expect(performance.getEntriesByType("resource").filter((entry) => entry.name.includes("tracker.example"))).toHaveLength(0);
    },
};

/** Rows read before access was refused stay gone when the person goes back to the filter they were read under. */
export const RefusedRowsStayGone: Story = {
    parameters: {
        msw: {
            handlers: handlers({
                list: ({ state }) => {
                    refusedReads.push(state);

                    return refusedReads.length === 1
                        ? {
                              endCursor: null,
                              hasMore: false,
                              issuesEnabled: true,
                              items: ISSUES.slice(0, 2),
                              repository: "acme/storefront",
                              status: "ok",
                              total: 2,
                              truncated: false,
                          }
                        : { status: "forbidden" };
                },
            }),
        },
    },
    play: async ({ canvas }) => {
        await canvas.findByText(TITLE, undefined, PAGE_WAIT);
        await userEvent.click(canvas.getByRole("button", { name: "Closed" }));
        await expect(await canvas.findByText("No access", undefined, PAGE_WAIT)).toBeVisible();

        let shownAgain = false;
        const observer = new MutationObserver(() => {
            shownAgain ||= canvas.queryByText(TITLE) !== null;
        });

        observer.observe(document.body, { childList: true, subtree: true });
        await userEvent.click(canvas.getByRole("button", { name: "Open" }));
        await waitFor(() => expect(refusedReads).toHaveLength(3));
        await expect(await canvas.findByText("No access", undefined, PAGE_WAIT)).toBeVisible();
        observer.disconnect();
        await expect(shownAgain).toBe(false);
    },
};
