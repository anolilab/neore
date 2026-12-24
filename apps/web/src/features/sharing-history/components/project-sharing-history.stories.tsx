import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { ago, DAY } from "@/storybook/clock";
import { ownedBy, OWNER } from "@/storybook/fixtures/owner";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";

import ProjectSharingHistory from "./project-sharing-history";

const events = lunora(api.sharing_history.functions.listSharingHistory, {
    continueCursor: null,
    page: [
        {
            actor: { type: "you" },
            at: ago(2 * DAY),
            id: "event_1",
            itemId: "project-1",
            itemKind: "ruleFile",
            kind: "ruleFile.access_changed",
            levelFrom: "view",
            levelTo: "suggest",
        },
        {
            actor: { name: "Grace Hopper", type: "person" },
            at: ago(DAY),
            id: "event_2",
            itemId: "project-1",
            itemKind: "ruleFile",
            kind: "proposal.requested",
        },
    ],
});

/** A project the signed-in persona owns. */
const ownProject = lunora(api.projects.functions.getProject, () => ownedBy({ _id: "project-1", title: "Storefront", userId: OWNER }) as never);

const meta = {
    args: { projectId: "project-1" },
    component: ProjectSharingHistory,
    decorators: [
        (Story) => (
            <div className="w-[40rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "padded", msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), ownProject, events) } } },
    title: "Projects/Sharing history",
} satisfies Meta<typeof ProjectSharingHistory>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The owner opens the history: what changed, and who did it. */
export const Opened: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Show history" }));

        await expect(await canvas.findByText(/Grace Hopper/)).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Hide history" })).toHaveAttribute("aria-expanded", "true");
    },
};

export const LoadFailed: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: lunoraHandlers(...userFixtures(), ownProject, lunoraError(api.sharing_history.functions.listSharingHistory, "FORBIDDEN")),
            },
        },
    },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement);

        await userEvent.click(await canvas.findByRole("button", { name: "Show history" }));

        await expect(await canvas.findByRole("alert")).toHaveTextContent("The sharing history could not be loaded.");
    },
};
