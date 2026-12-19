import { api } from "@neore/backend/api";
import { archivedQueryTerms, matchesArchivedQuery } from "@neore/backend/chat/archived-threads";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";

import type { ArchivedChat } from "@/features/settings/hooks/use-archived-chats";
import { ago, DAY } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers, lunoraPending } from "@/storybook/lunora";

import ArchivedChatsSettings from "./archived-chats-settings";

const ROWS: ArchivedChat[] = [
    {
        archivedAt: ago(DAY),
        computerName: "Studio Laptop",
        folder: "/home/ada/billing-service",
        isLocked: false,
        projectTitle: "Billing Rewrite",
        threadId: "thread-1",
        title: "Fix the invoice export",
    },
    { archivedAt: ago(3 * DAY), computerName: "Studio Laptop", folder: "parser-lab", isLocked: false, threadId: "thread-2", title: "Refactor the parser" },
    { archivedAt: ago(9 * DAY), isLocked: false, threadId: "thread-3", title: "Quarterly planning notes" },
    { archivedAt: ago(20 * DAY), isLocked: true, threadId: "thread-4" },
];

/** The server's search over the fixture rows; a search never answers with a locked chat. */
const matching = (rows: ArchivedChat[], query: string | undefined): ArchivedChat[] => {
    const terms = archivedQueryTerms(query);

    return rows.filter((row) =>
        row.isLocked
            ? terms.length === 0
            : matchesArchivedQuery(
                  {
                      computers: row.computerName === undefined ? [] : [row.computerName],
                      folders: row.folder === undefined ? [] : [row.folder],
                      projectTitle: row.projectTitle,
                      title: row.title,
                  },
                  terms,
              ),
    );
};

/** A stateful list: an unarchived chat leaves it, as it leaves the server's. */
const archivedFixtures = (initial: ArchivedChat[]) => {
    let rows = initial;

    return [
        ...userFixtures(),
        lunora(api.chat.archived_threads.listArchivedThreads, (args: { query?: string }) => {
            const page = matching(rows, args.query);

            return { continueCursor: null, isDone: true, page, scanned: rows.length };
        }),
        lunora(api.chat.functions.updateThread, (args: { threadId: string }) => {
            rows = rows.filter((row) => row.threadId !== args.threadId);

            return args.threadId;
        }),
    ];
};

const meta = {
    component: ArchivedChatsSettings,
    decorators: [
        (Story) => (
            <div className="w-[48rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: {
        layout: "padded",
        msw: { handlers: { lunora: lunoraHandlers(...archivedFixtures(ROWS)) } },
    },
    title: "Settings/Archived chats",
} satisfies Meta<typeof ArchivedChatsSettings>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Every archived chat, with its project, folder and computer, and the count in the live region. */
export const Default: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Fix the invoice export" })).toBeVisible();
        await expect(canvas.getByRole("status")).toHaveTextContent("4 archived chats");
        await expect(canvas.getByText("Billing Rewrite · /home/ada/billing-service · Studio Laptop")).toBeVisible();
    },
};

/** A locked chat is a stub: no title, and no way to restore it until it is unlocked. */
export const LockedChat: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Locked chat" })).toBeVisible();
        await expect(canvas.queryByRole("button", { name: /Unarchive Locked chat/u })).toBeNull();
    },
};

/** Typing narrows the list by the computer's name, and the count follows. */
export const Searching: Story = {
    play: async ({ canvas }) => {
        await canvas.findByRole("link", { name: "Fix the invoice export" });
        await userEvent.type(canvas.getByRole("searchbox", { name: "Search archived chats" }), "studio laptop");

        await waitFor(async () => await expect(canvas.getByRole("status")).toHaveTextContent("2 matching chats"));
        await expect(canvas.queryByRole("link", { name: "Quarterly planning notes" })).toBeNull();
    },
};

/** A search nothing answers. */
export const NoMatches: Story = {
    play: async ({ canvas }) => {
        await canvas.findByRole("link", { name: "Fix the invoice export" });
        await userEvent.type(canvas.getByRole("searchbox"), "zzz");

        await expect(await canvas.findByText("No archived chats match “zzz”.")).toBeVisible();
    },
};

/** Unarchiving drops the row and puts focus on the next row's button. */
export const Unarchive: Story = {
    play: async ({ canvas }) => {
        await lunoraAnswered(api.chat.archived_threads.listArchivedThreads);
        await userEvent.click(await canvas.findByRole("button", { name: "Unarchive Fix the invoice export" }));

        await waitFor(async () => await expect(canvas.queryByRole("link", { name: "Fix the invoice export" })).toBeNull());
        await waitFor(async () => await expect(canvas.getByRole("button", { name: "Unarchive Refactor the parser" })).toHaveFocus());
    },
};

export const Empty: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...archivedFixtures([])) } } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("No archived chats yet.")).toBeVisible();
    },
};

export const Loading: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), lunoraPending(api.chat.archived_threads.listArchivedThreads)) } } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Loading archived chats")).toBeInTheDocument();
    },
};

export const LoadFails: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), lunoraError(api.chat.archived_threads.listArchivedThreads, "INTERNAL_ERROR", "Could not read", 500)),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Could not load archived chats.")).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Try Again" })).toBeVisible();
    },
};
