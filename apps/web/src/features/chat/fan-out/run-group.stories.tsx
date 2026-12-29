import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";

import RunGroup from "./run-group";

type Run = ReturnOf<typeof api.acp.fan_out.getRun>;

const RUN: Run = [
    { agentLabel: "Claude Code", liveStreamId: "stream_1", modelName: "Opus 5", state: "working", threadId: "thread_1" },
    { agentLabel: "Claude Code", liveStreamId: "stream_2", modelName: "Sonnet 5", state: "waiting", threadId: "thread_2" },
    { agentLabel: "Codex", continuesLater: true, state: "ready", threadId: "thread_3" },
];

const withRun = (run: Run) => {
    return {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.acp.fan_out.getRun, run),
                    lunora(api.acp.remote.cancelHostTurn, { cancelled: true, delivered: true }),
                    lunora(api.acp.usage_limit_continue.cancelContinueAtReset, null),
                ),
            },
        },
    };
};

/** Under the message box of a chat that is one of several one message was sent to: the others, where each stands, and one Stop for all. */
const meta = {
    args: { threadId: "thread_1" },
    component: RunGroup,
    decorators: [
        (Story) => (
            <div className="flex p-4">
                <Story />
            </div>
        ),
    ],
    parameters: withRun(RUN),
    title: "Chat/Agents of one message",
} satisfies Meta<typeof RunGroup>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Open: Story = {
    play: async ({ canvasElement }) => {
        await userEvent.click(await within(canvasElement).findByRole("button", { name: "3 agents, 2 working" }));
        await expect(await screen.findByText("Claude Code (Opus 5)")).toHaveAttribute("aria-current", "page");
        await waitFor(() => expect(screen.getByRole("link", { name: "Claude Code (Sonnet 5)" })).toBeVisible());
        await expect(screen.getByRole("button", { name: "Stop all" })).toBeEnabled();
    },
};

export const StopsAll: Story = {
    play: async ({ canvasElement }) => {
        await userEvent.click(await within(canvasElement).findByRole("button", { name: "3 agents, 2 working" }));
        await userEvent.click(await screen.findByRole("button", { name: "Stop all" }));
        await lunoraAnswered(api.acp.remote.cancelHostTurn);
        await lunoraAnswered(api.acp.usage_limit_continue.cancelContinueAtReset);
    },
};

export const NothingRuns: Story = {
    parameters: withRun([
        { agentLabel: "Claude Code", archived: true, state: "ready", threadId: "thread_1" },
        { agentLabel: "Codex", state: "not_started", threadId: "thread_2" },
    ]),
    play: async ({ canvasElement }) => {
        await userEvent.click(await within(canvasElement).findByRole("button", { name: "2 agents" }));
        await expect(await screen.findByRole("button", { name: "Stop all" })).toHaveAttribute("aria-disabled", "true");
    },
};
