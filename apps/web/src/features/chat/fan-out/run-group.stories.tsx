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

type Plan = ReturnOf<typeof api.acp.keep_one.getKeepPlan>;

const PLAN: Plan = [
    { agentLabel: "Claude Code", branch: "neore/0a1b2c3d", modelName: "Sonnet 5", threadId: "thread_2", will: "remove" },
    { agentLabel: "Codex", reason: "outdated", threadId: "thread_3", will: "leave" },
];

const withRun = (run: Run, plan: Plan = PLAN) => {
    return {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.acp.fan_out.getRun, run),
                    lunora(api.acp.keep_one.getKeepPlan, plan),
                    lunora(
                        api.acp.keep_one.keepOnly,
                        plan.map(({ reason, threadId, will }) => {
                            return { threadId, will, ...(reason !== undefined && { reason }) };
                        }),
                    ),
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

export const AsksWhichOneToKeep: Story = {
    play: async ({ canvasElement }) => {
        await userEvent.click(await within(canvasElement).findByRole("button", { name: "3 agents, 2 working" }));
        await userEvent.click(await screen.findByRole("button", { name: "Keep this one" }));

        const dialog = within(await screen.findByRole("alertdialog", { name: "Keep only Claude Code (Opus 5)?" }));

        await expect(await dialog.findByText("Claude Code (Sonnet 5)")).toBeVisible();
        await expect(dialog.getByText(/committed to its branch neore\/0a1b2c3d/u)).toBeVisible();
        await expect(dialog.getByText(/The Neore app on that computer is too old/u)).toBeVisible();
        await expect(dialog.getByRole("button", { name: "Keep this one" })).toBeEnabled();
    },
};

export const KeepsOne: Story = {
    play: async (context) => {
        await AsksWhichOneToKeep.play?.(context);
        await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Keep this one" }));
        await lunoraAnswered(api.acp.keep_one.keepOnly);
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    },
};

export const OneWasKept: Story = {
    parameters: withRun([
        { agentLabel: "Claude Code", modelName: "Opus 5", state: "ready", threadId: "thread_1" },
        { agentLabel: "Claude Code", archived: true, modelName: "Sonnet 5", retire: { state: "removed" }, state: "ready", threadId: "thread_2" },
        { agentLabel: "Codex", retire: { reason: "ignored_files", state: "stayed" }, state: "ready", threadId: "thread_3" },
    ]),
    play: async ({ canvasElement }) => {
        await userEvent.click(await within(canvasElement).findByRole("button", { name: "3 agents" }));
        await waitFor(() => expect(screen.getByText("Folder removed · Archived")).toBeVisible());
        await expect(screen.getByText("Folder stays")).toBeVisible();
    },
};
