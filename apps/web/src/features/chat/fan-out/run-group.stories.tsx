import type { ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraAnswered, lunoraHandlers } from "@/storybook/lunora";

import RunGroup from "./run-group";

/** For what comes after an answer or a movement: on a loaded machine a dialog takes more than the default second to close. */
const STATE_WAIT = { timeout: 15_000 } as const;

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

const CHANGES: ReturnOf<typeof api.acp.run_changes.getRunChanges> = [
    {
        agentLabel: "Claude Code",
        modelName: "Opus 5",
        threadId: "thread_1",
        turns: [
            { files: [{ added: 2, path: "src/greeting/hello.ts", removed: 1 }], hasPatch: true, messageId: "message_1" },
            { files: [{ added: 40, path: "src/greeting/hello.ts", removed: 0 }], hasPatch: false, messageId: "message_2" },
        ],
    },
    {
        agentLabel: "Claude Code",
        hasOlder: true,
        modelName: "Sonnet 5",
        threadId: "thread_2",
        turns: [
            {
                files: [
                    { added: 1, path: "README.md", removed: 0 },
                    { added: 1, path: "src/greeting/hello.ts", removed: 1 },
                ],
                hasPatch: true,
                messageId: "message_3",
            },
        ],
    },
    { agentLabel: "Codex", isLocked: true, threadId: "thread_3", turns: [] },
];

const patchOf = (line: string): string => `--- a/src/greeting/hello.ts\n+++ b/src/greeting/hello.ts\n@@ -1 +1 @@\n-export const hello = "hi";\n+${line}\n`;

const withRun = (run: Run, plan: Plan = PLAN) => {
    return {
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.acp.fan_out.getRun, run),
                    lunora(api.acp.run_changes.getRunChanges, CHANGES),
                    lunora(api.chat.agent_patch.getAgentPatch, ({ messageId }) => {
                        return { patch: patchOf(messageId === "message_1" ? 'export const hello = "hello";' : "export const hello = greet();") };
                    }),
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
        await waitFor(() => expect(screen.getByRole("link", { name: "Claude Code (Sonnet 5)" })).toBeVisible(), STATE_WAIT);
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

export const ComparesChanges: Story = {
    play: async ({ canvasElement }) => {
        await userEvent.click(await within(canvasElement).findByRole("button", { name: "3 agents, 2 working" }));
        await userEvent.click(await screen.findByRole("button", { name: "Compare changes" }));

        const dialog = within(await screen.findByRole("dialog", { name: "Changes of the agents of this message" }));
        const table = within(await dialog.findByRole("table"));

        // The file two of them wrote comes first.
        await expect(table.getAllByRole("rowheader").map(({ textContent }) => textContent)).toEqual(["src/greeting/hello.ts", "README.md"]);
        await expect(table.getAllByRole("cell")[0]).toHaveTextContent("+42 −1");
        // It is seen once the dialog has opened.
        await waitFor(() => expect(dialog.getByText(/changed through a shell command are not listed/u)).toBeVisible(), STATE_WAIT);
        await expect(dialog.getByText("Codex: this chat is locked, so its changes are not shown.")).toBeVisible();
        await expect(dialog.getByText("Claude Code (Sonnet 5): only the changes of its latest turns are shown.")).toBeVisible();
    },
};

export const ComparesOneFile: Story = {
    play: async (context) => {
        await ComparesChanges.play?.(context);

        const dialog = within(screen.getByRole("dialog"));

        await userEvent.click(dialog.getByRole("button", { name: "src/greeting/hello.ts" }));
        await waitFor(() => expect(dialog.getByRole("button", { name: "All files" })).toHaveFocus(), STATE_WAIT);

        const first = within(dialog.getByRole("region", { name: "Claude Code (Opus 5)" }));
        const second = within(dialog.getByRole("region", { name: "Claude Code (Sonnet 5)" }));
        const third = within(dialog.getByRole("region", { name: "Codex" }));

        await expect(await first.findByRole("button", { name: "Change 1 of 2" })).toHaveAttribute("aria-expanded", "true");
        await expect(dialog.getByRole("status")).toHaveTextContent("An agent still works, so there may be more by now.");
        await waitFor(() => expect(first.getByTestId("host-changes-patch")).toHaveTextContent('+export const hello = "hello";'), STATE_WAIT);
        await expect(first.getByText("The diff of this turn was too large to keep.")).toBeVisible();
        await waitFor(() => expect(second.getByTestId("host-changes-patch")).toHaveTextContent("+export const hello = greet();"), STATE_WAIT);
        await expect(third.getByText("No change of this file was recorded.")).toBeVisible();
    },
};

export const GoesBackToTheFiles: Story = {
    play: async (context) => {
        await ComparesOneFile.play?.(context);
        await userEvent.click(screen.getByRole("button", { name: "All files" }));
        await waitFor(() => expect(screen.getByRole("button", { name: "src/greeting/hello.ts" })).toHaveFocus(), STATE_WAIT);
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
        await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull(), STATE_WAIT);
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
        await waitFor(() => expect(screen.getByText("Folder removed · Archived")).toBeVisible(), STATE_WAIT);
        await expect(screen.getByText("Folder stays")).toBeVisible();
    },
};
