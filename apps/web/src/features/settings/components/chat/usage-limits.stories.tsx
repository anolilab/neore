import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";

import type { NativeAgentQuota } from "@/lib/native/agent-quotas";
import { ago, DAY, HOUR, MINUTE } from "@/storybook/clock";
import { usageFixtures } from "@/storybook/fixtures/account";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraError, lunoraHandlers } from "@/storybook/lunora";

import UsageLimits from "./usage-limits";

/** The data arrives after the first render; a loaded machine outlasts the default second. */
const WAIT = { timeout: 15_000 } as const;

const LIMITS = {
    audio: { capacity: 5, remaining: 5 },
    image: { capacity: 5, remaining: 1, resetsAt: ago(-3 * HOUR) },
    text: { capacity: 20, remaining: 0, resetsAt: ago(-20 * HOUR) },
    tier: "free" as const,
    video: { capacity: 5, remaining: 4, resetsAt: ago(-30 * MINUTE) },
};

const handlers = (...own: LunoraFixture[]) => {
    return { lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...usageFixtures(), ...own) };
};

const meta = {
    component: UsageLimits,
    parameters: { msw: { handlers: handlers(lunora(api.chat.functions.getMessageRateLimit, LIMITS)) } },
    title: "Settings/Usage limits",
} satisfies Meta<typeof UsageLimits>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Daily limits in three states: untouched, almost used up and used up, with the time each resets. */
export const Daily: Story = {
    play: async ({ canvas }) => {
        const daily = within(await canvas.findByRole("region", { name: "Daily limits" }, WAIT));

        await expect(daily.getByRole("progressbar", { name: "Text messages" })).toHaveAttribute("aria-valuetext", "20 of 20 used");
        await expect(daily.getAllByText(/^Resets /)).toHaveLength(3);
    },
};

const QUOTAS: NativeAgentQuota[] = [
    {
        agentKey: "claude",
        agentLabel: "Claude Code",
        at: ago(12 * MINUTE),
        id: "claude",
        pools: [
            {
                label: "Plan usage",
                meters: [
                    { label: "5-hour limit", resetsAt: ago(-2 * HOUR), status: "warning", usedPercent: 86 },
                    { label: "Weekly limit", resetsAt: ago(-4 * DAY), status: "ok", usedPercent: 31 },
                ],
            },
        ],
    },
    {
        agentKey: "codex",
        agentLabel: "Codex",
        at: ago(DAY),
        id: "codex",
        place: "Build server",
        pools: [{ meters: [{ label: "Weekly limit", resetsAt: ago(-2 * DAY), status: "exceeded" }] }],
    },
];

const withNative = (agentQuotas: () => Promise<unknown>) => () => {
    const page = globalThis as { neoreNative?: unknown };

    // The three calls every shell has: without them the page takes the bridge for something else (`getNative`).
    page.neoreNative = {
        agentQuotas,
        capabilities: ["agent-quotas"],
        notify: async () => {},
        onCompose: () => () => {},
        takePendingCompose: async () => false,
    };

    return () => {
        delete page.neoreNative;
    };
};

/** The desktop app: the plans of two agents' own accounts, one of them on a server. */
export const CodingAgents: Story = {
    beforeEach: withNative(async () => QUOTAS),
    play: async ({ canvas }) => {
        const claude = within(await canvas.findByRole("region", { name: "Claude Code" }, WAIT));

        await expect(claude.getByRole("progressbar", { name: "Plan usage · 5-hour limit" })).toHaveAttribute("aria-valuetext", "86% used");
        await expect(within(canvas.getByRole("region", { name: "Codex on Build server" })).getByText("Limit reached")).toBeVisible();
    },
};

/** The desktop app before any agent has reported. */
export const NoAgentReport: Story = {
    beforeEach: withNative(async () => []),
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/shows here after its next reply/, undefined, WAIT)).toBeVisible();
    },
};

/** An admin, who has no daily limits. */
export const Unlimited: Story = {
    parameters: { msw: { handlers: handlers(lunora(api.chat.functions.getMessageRateLimit, null)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Your account has no daily limits.", undefined, WAIT)).toBeVisible();
    },
};

export const Failed: Story = {
    parameters: { msw: { handlers: handlers(lunoraError(api.chat.functions.getMessageRateLimit, "INTERNAL", "boom")) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Could not load your limits.", undefined, WAIT)).toBeVisible();
    },
};
