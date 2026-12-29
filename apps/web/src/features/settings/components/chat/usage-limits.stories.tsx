import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, within } from "storybook/test";

import { ago, HOUR, MINUTE } from "@/storybook/clock";
import { usageFixtures } from "@/storybook/fixtures/account";
import { AGENT_QUOTAS, withAgentQuotas } from "@/storybook/fixtures/agent-quotas";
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

/** The desktop app: the plans of two agents' own accounts, one of them on a server. */
export const CodingAgents: Story = {
    beforeEach: withAgentQuotas(async () => AGENT_QUOTAS),
    play: async ({ canvas }) => {
        const claude = within(await canvas.findByRole("region", { name: "Claude Code" }, WAIT));

        await expect(claude.getByRole("progressbar", { name: "Plan usage · 5-hour limit" })).toHaveAttribute("aria-valuetext", "86% used");
        await expect(within(canvas.getByRole("region", { name: "Codex on Build server" })).getByText("Limit reached")).toBeVisible();
    },
};

/** The desktop app before any agent has reported. */
export const NoAgentReport: Story = {
    beforeEach: withAgentQuotas(async () => []),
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
