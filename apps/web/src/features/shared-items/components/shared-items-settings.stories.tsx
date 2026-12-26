import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { ago, DAY } from "@/storybook/clock";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";
import { pressable } from "@/storybook/play";

import type { SharedItem } from "../lib/shared-item";
import SharedItemsSettings from "./shared-items-settings";

const IN_A_WEEK = ago(-7 * DAY);

const SHARES: ReadonlyArray<SharedItem> = [
    { audience: "anyone", itemId: "thread_1", kind: "chat_public", shareId: "thread_1", title: "Launch plan" },
    { audience: "anyone", expiresAt: IN_A_WEEK, itemId: "thread_2", kind: "chat_snapshot", sharedAt: ago(DAY), shareId: "snapshot_1", title: "Pricing notes" },
    {
        itemId: "thread_1",
        kind: "chat_organization",
        organizationId: "org_1",
        permission: "read",
        sharedAt: ago(2 * DAY),
        shareId: "thread_1",
        title: "Launch plan",
    },
    {
        itemId: "thread_1",
        kind: "chat_person",
        permission: "write",
        person: { email: "grace@example.com", id: "user_grace", name: "Grace Hopper" },
        sharedAt: ago(3 * DAY),
        shareId: "user_grace",
        title: "Launch plan",
    },
    { expiresAt: IN_A_WEEK, itemId: "page_1", kind: "page_invite", permission: "comment", sharedAt: ago(DAY), shareId: "invite_1", title: "Handbook" },
];

const backend = { shares: [...SHARES] };

const list = lunora(
    api.shared_items.functions.listSharedItems,
    () => ({ continueCursor: null, organizations: [{ id: "org_1", name: "Analytical Engines" }], page: backend.shares }) as never,
);

const unpublish = lunora(api.chat.sharing.toggleThreadVisibility, () => {
    backend.shares = backend.shares.filter((share) => share.kind !== "chat_public");

    return { isPublic: false };
});

const meta = {
    beforeEach: () => {
        backend.shares = [...SHARES];
    },
    component: SharedItemsSettings,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), list, unpublish) } } },
    title: "Settings/Shared by you",
} satisfies Meta<typeof SharedItemsSettings>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Links, an organization, a person and an invite, each under who it reaches. */
export const Everything: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await expect(await canvas.findByText("5 things shared")).toBeVisible();
        await expect(canvas.getByText(/Grace Hopper/u)).toBeVisible();
    },
};

/** A public link is ended after the question, and leaves the list. */
export const StopSharing: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);
        const name = "Stop sharing Launch plan (Chat: public link)";

        await userEvent.click(await pressable(canvas, name));
        await userEvent.click(await pressable(screen, "Stop sharing"));
        await waitFor(async () => await expect(canvas.queryByRole("button", { name })).toBeNull());
        await expect(await canvas.findByText("4 things shared")).toBeVisible();
    },
};

export const NothingShared: Story = {
    beforeEach: () => {
        backend.shares = [];
    },
    play: async ({ canvasElement }) => {
        await expect(await within(canvasElement).findByText(/Nothing of yours is shared/u)).toBeVisible();
    },
};

export const LoadFailed: Story = {
    parameters: {
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), lunoraError(api.shared_items.functions.listSharedItems, "FORBIDDEN")) } },
    },
    play: async ({ canvasElement }) => {
        await expect(await within(canvasElement).findByText("Could not load what you share.")).toBeVisible();
    },
};
