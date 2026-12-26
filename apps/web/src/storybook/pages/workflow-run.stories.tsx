import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent } from "storybook/test";

import { Route as WorkflowRunRoute } from "@/routes/(chat)/workflow/$workflowId_.runs.$runId";
import { Route as WorkflowLayoutRoute } from "@/routes/(chat)/workflow/route";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { RUN_ID, WORKFLOW_ID, workflowRunFixtures } from "@/storybook/fixtures/workflow";
import { lunoraHandlers } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

const PAGE_WAIT = { timeout: 20_000 } as const;

const withRun = (state: "failed" | "waiting") => {
    return {
        msw: {
            handlers: {
                gateway: gatewayModelsHandler(),
                lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...workflowRunFixtures(state)),
            },
        },
    };
};

/** One run of a workflow: its steps, a question it waits on, and what can be done once it has ended. */
const meta = {
    args: {
        levels: [
            { path: "workflow", route: WorkflowLayoutRoute },
            { path: "$workflowId/runs/$runId", route: WorkflowRunRoute },
        ],
        url: `/workflow/${WORKFLOW_ID}/runs/${RUN_ID}`,
    },
    component: StoryPage,
    parameters: { layout: "fullscreen", ...withRun("waiting") },
    title: "Pages/Workflow run",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** The run waits on its owner: the question is there without opening its step, and the run can be stopped. */
export const WaitingForAnswer: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Send it" }, PAGE_WAIT)).toBeVisible();
        await expect(await canvas.findByRole("button", { name: "Stop" }, PAGE_WAIT)).toBeVisible();
    },
};

/** The run ended with a failed step: why is shown, and a new run can start from any step. */
export const Failed: Story = {
    parameters: withRun("failed"),
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: /^Inputs/u }, PAGE_WAIT));
        const again = await canvas.findAllByRole("button", { name: "Run again from here" }, PAGE_WAIT);

        await expect(again.length).toBeGreaterThan(0);
    },
};
