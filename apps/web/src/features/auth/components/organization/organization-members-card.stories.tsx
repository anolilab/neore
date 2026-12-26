import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";

import type { TeamPlanOptions } from "@/storybook/fixtures/team-plan";
import { permissionHandlers, teamPlanFixtures } from "@/storybook/fixtures/team-plan";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";

import OrganizationMembersCard from "./organization-members-card";

const handlersFor = (plan: TeamPlanOptions, { canInvite = true }: { canInvite?: boolean } = {}) => {
    return { msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ...teamPlanFixtures(plan)), permissions: permissionHandlers({ canInvite }) } } };
};

/** The members tab: without Team the invitation button makes way for one line, and the people who are there stay listed. */
const meta = {
    component: OrganizationMembersCard,
    decorators: [
        (Story) => (
            <div className="flex w-[44rem] max-w-full flex-col gap-6">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", persona: "org-member" },
    title: "Settings/Organization members without Team",
} satisfies Meta<typeof OrganizationMembersCard>;

export default meta;

type Story = StoryObj<typeof meta>;

const WAIT = { timeout: 15_000 } as const;

export const FreeOwner: Story = {
    parameters: handlersFor({ isOwner: true, isTeamPlan: false }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByText("Work with others", {}, WAIT);
        await expect(canvas.getByRole("button", { name: "Get Team" })).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "Send Invitation" })).toBeNull();
        await expect(await canvas.findByText("Katherine Johnson", {}, WAIT)).toBeVisible();
    },
};

/** An admin may invite but not buy: the line says to ask an owner, and has no button. */
export const FreeAdmin: Story = {
    parameters: handlersFor({ isOwner: false, isTeamPlan: false }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByText("Ask an owner of the organization to get Team.", {}, WAIT);
        await expect(canvas.queryByRole("button", { name: "Get Team" })).toBeNull();
    },
};

/** A member who may not invite is shown no line. */
export const FreeMember: Story = {
    parameters: handlersFor({ isOwner: false, isTeamPlan: false }, { canInvite: false }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByText("Katherine Johnson", {}, WAIT);
        await expect(canvas.queryByText("Work with others")).toBeNull();
    },
};

/** Team has ended: the owner is told at the top, nobody is lost, and no second line is added. */
export const EndedOwner: Story = {
    parameters: handlersFor({ hadTeam: true, isOwner: true, isTeamPlan: false, teamEndedAt: Date.UTC(2026, 0, 12) }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByRole("button", { name: "Get Team again" }, WAIT);
        await expect(await canvas.findByText("Katherine Johnson")).toBeVisible();
        await expect(canvas.queryByText("Work with others")).toBeNull();
    },
};

/** On Team, or with the limit off or Team not for sale: the card as it was. */
export const OnTeam: Story = {
    parameters: handlersFor({ isOwner: true, isTeamPlan: true }),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await canvas.findByRole("button", { name: "Send Invitation" }, WAIT);
        await expect(canvas.queryByText("Work with others")).toBeNull();
    },
};
