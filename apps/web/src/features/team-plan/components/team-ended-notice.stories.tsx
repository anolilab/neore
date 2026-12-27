import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";

import { teamPlanFixtures } from "@/storybook/fixtures/team-plan";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";

import TeamEndedNotice from "./team-ended-notice";

const handlersFor = (options: Parameters<typeof teamPlanFixtures>[0]) => {
    return { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...teamPlanFixtures(options)) } } };
};

/** What an owner sees at the top of the members and organization tabs when Team has ended. */
const meta = {
    component: TeamEndedNotice,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Team has ended",
} satisfies Meta<typeof TeamEndedNotice>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

export const WithDate: Story = {
    parameters: handlersFor({ hadTeam: true, teamEndedAt: Date.UTC(2026, 0, 12) }),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByRole("button", { name: "Get Team again" }, WAIT);
    },
};

/** The payment record has no date for it: the notice says that Team has ended, and not when. */
export const WithoutDate: Story = {
    parameters: handlersFor({ hadTeam: true, teamEndedAt: null }),
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByText("Team has ended", {}, WAIT);
    },
};

/** Only owners are asked to buy: an admin sees nothing here. */
export const AdminSeesNothing: Story = {
    parameters: handlersFor({ hadTeam: true, isOwner: false }),
    play: async ({ canvasElement }) => {
        await new Promise((resolve) => {
            setTimeout(resolve, 800);
        });
        await expect(within(canvasElement).queryByRole("button")).toBeNull();
    },
};
