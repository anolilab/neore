import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { sharedFixtures } from "@/storybook/fixtures/shared";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";

import SharedViewSwitch from "./shared-view-switch";

const meta = {
    component: SharedViewSwitch,
    decorators: [
        (Story) => (
            <div className="bg-background text-foreground w-72 p-3">
                <Story />
            </div>
        ),
    ],
    // The saved side is in this browser (`neore-ui-state`): every run starts on Mine, whatever an earlier run chose.
    beforeEach: () => {
        useUIStateStore.getState().setUserPreferences({ sharedViewUsers: undefined });
    },
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...sharedFixtures()) } }, persona: "org-member" },
    title: "Chat/Mine and Shared switch",
} satisfies Meta<typeof SharedViewSwitch>;

export default meta;

type Story = StoryObj<typeof meta>;

/** With an active organization the switch starts on Mine; a click on Shared selects it. */
export const OrganizationMember: Story = {
    play: async ({ canvas }) => {
        const mine = await canvas.findByRole("button", { name: "Mine" });

        await expect(mine).toHaveAttribute("aria-pressed", "true");
        await userEvent.click(canvas.getByRole("button", { name: "Shared" }));
        await waitFor(async () => await expect(canvas.getByRole("button", { name: "Shared" })).toHaveAttribute("aria-pressed", "true"));
        // Pressing the side already chosen keeps it: one side is always chosen.
        await userEvent.click(canvas.getByRole("button", { name: "Shared" }));
        await expect(canvas.getByRole("button", { name: "Shared" })).toHaveAttribute("aria-pressed", "true");
    },
};

/** No organization, but someone invited the person to a chat: the switch is there. */
export const InvitedOnly: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...sharedFixtures({ organization: [] })) } }, persona: "pro" },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Shared" })).toBeVisible();
    },
};

/** No organization and no grant: only Mine, so no switch. */
export const NothingShared: Story = {
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...sharedFixtures({ invited: [], organization: [] })) } }, persona: "pro" },
    play: async ({ canvas }) => {
        await waitFor(async () => await expect(canvas.queryByRole("button")).toBeNull());
    },
};
