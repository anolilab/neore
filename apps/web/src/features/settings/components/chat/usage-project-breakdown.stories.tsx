import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { permissionHandlers, teamPlanFixtures } from "@/storybook/fixtures/team-plan";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";

import UsageProjectBreakdown from "./usage-project-breakdown";

const WAIT = { timeout: 15_000 } as const;

const TOTALS = { costMicrodollars: 140_000, replies: 12, tokens: 9000 };

/** The usage page's project card, for an administrator who may switch between their own usage and the organization's. */
const meta = {
    args: { backfilling: false, days: 30 },
    component: UsageProjectBreakdown,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: {
        layout: "padded",
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    ...teamPlanFixtures({ isOwner: true, isTeamPlan: false }),
                    lunora(api.usage.activity.getProjectBreakdown, {
                        noProject: { costMicrodollars: 0, replies: 0, tokens: 0 },
                        projects: [{ ...TOTALS, projectKey: "p1", title: "Website" }],
                        total: TOTALS,
                        truncated: false,
                    }),
                    lunoraError(api.usage.organization.getOrganizationProjectUsage, "FORBIDDEN", "This needs an organization on the Team plan.", 403, {
                        code: "TEAM_PLAN_REQUIRED",
                    }),
                ),
                permissions: permissionHandlers(),
            },
        },
        persona: "org-member",
    },
    title: "Settings/Usage by project without Team",
} satisfies Meta<typeof UsageProjectBreakdown>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Mine is free and shows the person's own projects. */
export const Mine: Story = {
    play: async ({ canvasElement }) => {
        await within(canvasElement).findByText("Website", {}, WAIT);
    },
};

/** Organization: the refusal is a line that says it comes with Team, not an error. */
export const OrganizationNeedsTeam: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Organization" }, WAIT));
        await canvas.findByText("The organization's usage comes with Team", {}, WAIT);
        await expect(await canvas.findByRole("button", { name: "Get Team" }, WAIT)).toBeVisible();
        await expect(canvas.queryByRole("alert")).toBeNull();
    },
};
