import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import { ago, DAY } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";

import ArchivedRetentionCard from "./archived-retention-card";

type Days = 30 | 90 | 365;

interface Scheduled {
    deletesAt: number;
    isLocked: boolean;
    threadId: string;
    title?: string;
}

/** A stateful setting and list: a kept chat leaves the list, and turning the setting off empties it, as on the server. */
const retentionFixtures = ({ organizationDays, ownDays, scheduled = [] }: { organizationDays?: Days; ownDays?: Days; scheduled?: Scheduled[] } = {}) => {
    let own = ownDays;
    let rows = scheduled;

    return [
        ...userFixtures(),
        lunora(api.chat.archive_retention.getArchivedRetention, () => {
            return { unreadable: false, ...(own !== undefined && { ownDays: own }), ...(organizationDays !== undefined && { organizationDays }) };
        }),
        lunora(api.chat.archive_retention.setArchivedRetention, (args: { days: Days | null }) => {
            own = args.days ?? undefined;
            rows = [];

            return null;
        }),
        lunora(api.chat.archive_retention.listScheduledArchivedChats, () => {
            return { continueCursor: null, isDone: true, page: rows };
        }),
        lunora(api.chat.archive_retention.keepArchivedChat, (args: { threadId: string }) => {
            rows = rows.filter((row) => row.threadId !== args.threadId);

            return null;
        }),
        lunora(api.chat.archive_retention.previewArchivedRetention, () => {
            return {
                continueCursor: null,
                count: 3,
                isDone: true,
                locked: 1,
                titles: [
                    { threadId: "thread-1", title: "Fix the invoice export" },
                    { threadId: "thread-2", title: "Quarterly planning notes" },
                ],
            };
        }),
    ];
};

const SCHEDULED: Scheduled[] = [
    { deletesAt: ago(-2 * DAY), isLocked: false, threadId: "thread-1", title: "Fix the invoice export" },
    { deletesAt: ago(-6 * DAY), isLocked: true, threadId: "thread-3" },
];

const meta = {
    component: ArchivedRetentionCard,
    decorators: [
        (Story) => (
            <div className="w-[48rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: {
        layout: "padded",
        msw: { handlers: { lunora: lunoraHandlers(...retentionFixtures()) } },
    },
    title: "Settings/Delete old archived chats",
} satisfies Meta<typeof ArchivedRetentionCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const openConfirm = async () => {
    const choice = await screen.findByRole("combobox", { name: "Delete archived chats after" });

    await waitFor(async () => await expect(choice).toBeEnabled());
    await userEvent.click(choice);
    await userEvent.click(await screen.findByRole("option", { name: "90 days" }));
};

/** Off, as every account starts. */
export const Default: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("combobox", { name: "Delete archived chats after" })).toHaveTextContent("Never");
        await expect(canvas.queryByText("Will be deleted")).toBeNull();
    },
};

/** Before a time is turned on, the dialog names what would go: open chats by title, a locked one only in the number. */
export const Confirm: Story = {
    play: async () => {
        await openConfirm();

        // The dialog fades in.
        await waitFor(async () => await expect(screen.getByText("3 archived chats would be deleted.")).toBeVisible());
        await expect(screen.getByText("Quarterly planning notes")).toBeVisible();
        await expect(screen.getByText("1 of them is locked and not named here.")).toBeVisible();
        await expect(screen.getByRole("button", { name: "Turn on" })).toBeEnabled();
    },
};

/** The chats could not be counted, so nothing can be turned on. */
export const CountFails: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...retentionFixtures(),
                    lunoraError(api.chat.archive_retention.previewArchivedRetention, "INTERNAL_ERROR", "Could not read", 500),
                ),
            },
        },
    },
    play: async () => {
        await openConfirm();

        await waitFor(async () => await expect(screen.getByRole("alert")).toBeVisible(), { timeout: 10_000 });
        await expect(screen.getByRole("button", { name: "Turn on" })).toBeDisabled();
    },
};

/** Where the notice leads: what will go and when, each with a way to keep it. */
export const Announced: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...retentionFixtures({ organizationDays: 30, ownDays: 90, scheduled: SCHEDULED })) } } },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Keep Fix the invoice export" }));

        await waitFor(async () => await expect(canvas.queryByText("Fix the invoice export")).toBeNull());
        await expect(canvas.getByRole("button", { name: "Keep Locked chat" })).toBeVisible();
    },
};
