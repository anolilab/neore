import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, within } from "storybook/test";

import { chatFixtures, THREAD_IDS } from "@/storybook/fixtures/chat";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";

import ThreadStatsDialog from "./thread-stats-dialog";

const WAIT = { timeout: 15_000 } as const;

const OWN = [
    { byok: false, costMicrodollars: 412_000, inputTokens: 182_000, model: "anthropic/claude-sonnet-4.5", outputTokens: 24_000, unpricedSteps: 0 },
    { byok: false, costMicrodollars: 9000, inputTokens: 12_000, model: "google/gemini-3-flash-preview", outputTokens: 1900, unpricedSteps: 0 },
];
const DELEGATED = [
    { byok: false, costMicrodollars: 1_240_000, inputTokens: 910_000, model: "anthropic/claude-sonnet-4.5", outputTokens: 61_000, unpricedSteps: 2 },
];

const handlers = (...own: LunoraFixture[]) => {
    return {
        lunora: lunoraHandlers(
            ...userFixtures(),
            ...shellFixtures(),
            ...chatFixtures(),
            lunora(api.chat.functions.getThreadExportPage, { continueCursor: null, isDone: true, messages: [], thread: null } as never),
            ...own,
        ),
    };
};

const usage = lunora(api.chat.thread_cost.getThreadModelUsage, ({ threadId }: { threadId: string }) => {
    return { models: threadId === THREAD_IDS.main ? OWN : DELEGATED };
});

const meta = {
    args: { onOpenChange: fn(), open: true, threadId: THREAD_IDS.main },
    component: ThreadStatsDialog,
    title: "Chat/Thread statistics",
} satisfies Meta<typeof ThreadStatsDialog>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A chat that handed work to two sub-agents: their share stands beside the whole cost of each model. */
export const WithSubAgents: Story = {
    parameters: {
        msw: {
            handlers: handlers(
                lunora(api.chat.thread_cost.listDelegatedThreads, { threads: [THREAD_IDS.recent], truncated: false, unread: 1 } as never),
                usage,
            ),
        },
    },
    play: async () => {
        const costs = within(await screen.findByRole("region", { name: "Cost by model" }, WAIT));

        await expect(costs.getByRole("columnheader", { name: "Sub-agents" })).toBeVisible();
        await expect(costs.getByRole("row", { name: /^Total/ })).toHaveTextContent("≥ $1.66");
        await expect(costs.getByText(/1 sub-agent is not counted/)).toBeVisible();
    },
};

/** A chat that worked alone: no column for sub-agents. */
export const OwnWorkOnly: Story = {
    parameters: {
        msw: { handlers: handlers(lunora(api.chat.thread_cost.listDelegatedThreads, { threads: [], truncated: false, unread: 0 }), usage) },
    },
    play: async () => {
        const costs = within(await screen.findByRole("region", { name: "Cost by model" }, WAIT));

        await expect(costs.queryByRole("columnheader", { name: "Sub-agents" })).not.toBeInTheDocument();
    },
};

export const CostFailed: Story = {
    parameters: { msw: { handlers: handlers(lunoraError(api.chat.thread_cost.listDelegatedThreads, "INTERNAL", "boom")) } },
    play: async () => {
        await expect(await screen.findByText("Could not load the cost by model.", undefined, WAIT)).toBeVisible();
    },
};
