import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { INVITED, ORGANIZATION_SHARED, sharedFixtures } from "@/storybook/fixtures/shared";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraError, lunoraHandlers, lunoraPending } from "@/storybook/lunora";

import SharedThreadList from "./shared-thread-list";

/**
 * The list is read twice (the organization resolves after the session), so a lookup needs longer than the 1 s default on a loaded
 * runner. Page stories pick their own wait (5 to 20 s); this one is 10 s because a story here chains two lookups, and both must fit the
 * 30 s test limit.
 */
const PAGE_WAIT = { timeout: 10_000 } as const;

const meta = {
    component: SharedThreadList,
    decorators: [
        (Story) => (
            // The sidebar's width.
            <div className="bg-background text-foreground w-full max-w-72 py-2">
                <Story />
            </div>
        ),
    ],
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...sharedFixtures()) } }, persona: "org-member" },
    title: "Chat/Shared list",
} satisfies Meta<typeof SharedThreadList>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Both sources, both permissions, a chat with no title yet and a long title; newest first, the untimed row last. */
export const Default: Story = {
    play: async ({ canvas }) => {
        // The organization resolves after the session: the list first holds the invite rows alone, then is read again with the
        // organization's. Wait for all of them, looking the list up each time, as the first one is replaced.
        await waitFor(async () => await expect(canvas.getAllByRole("listitem")).toHaveLength(INVITED.length + ORGANIZATION_SHARED.length), PAGE_WAIT);

        const list = canvas.getByRole("list", { name: "Shared chats" });

        await expect(within(list).getByText("Shared chat")).toBeVisible();
        await expect(within(list).getAllByText("Can edit")).toHaveLength(1);
        await expect(within(list).getAllByText("Can view")).toHaveLength(4);
        await expect(within(list).getAllByRole("img", { name: "Shared with your organization" })).toHaveLength(2);
    },
};

/** The same list on a 320 px screen: the long title truncates, the badge stays whole. */
export const Narrow: Story = {
    globals: { viewport: { isRotated: false, value: "narrow" } },
    parameters: { viewport: { options: { narrow: { name: "Narrow (320 px)", styles: { height: "640px", width: "320px" }, type: "mobile" } } } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/Orbital insertion walkthrough/u, undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getAllByText("Can view")[0]).toBeVisible();
    },
};

export const Empty: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...sharedFixtures({ invited: [], organization: [] })) } } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Nothing has been shared with you yet.", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Loading: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunoraPending(api.chat.sharing.listThreadsSharedWithMe),
                    lunoraPending(api.chat.sharing.listOrganizationSharedThreads),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("status", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const LoadFailed: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunoraError(api.chat.sharing.listThreadsSharedWithMe, "INTERNAL", "Something went wrong", 500),
                    lunora(api.chat.sharing.listOrganizationSharedThreads, { continueCursor: null, isDone: true, page: [] }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("alert", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Try again" })).toBeVisible();
    },
};

/** A click on a chat whose grant ended since the list was read: the row turns into "No longer shared". */
export const NoLongerShared: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...sharedFixtures({ refused: true })) } } },
    play: async ({ canvas }) => {
        // The organization resolves after the session and the list is read again for it, which ends any open made before (an open
        // belongs to one account and organization). Click once the organization's rows are in, as `Default` waits for them.
        await waitFor(async () => await expect(canvas.getAllByRole("listitem")).toHaveLength(INVITED.length + ORGANIZATION_SHARED.length), PAGE_WAIT);
        await userEvent.click(canvas.getByRole("link", { name: /Quarterly planning notes/u }));
        await lunoraAnswered(api.chat.sharing.getMyThreadAccess);

        await expect(await canvas.findByText("No longer shared", undefined, PAGE_WAIT)).toBeVisible();
        await expect(canvas.queryByRole("link", { name: /Quarterly planning notes/u })).toBeNull();
    },
};
