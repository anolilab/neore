import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";

import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as UsageRoute } from "@/routes/_shortcut/usage";
import { ago, DAY } from "@/storybook/clock";
import { agentUsageFixtures, usageFixtures } from "@/storybook/fixtures/account";
import { AGENT_QUOTAS, AGENT_WINDOW_USE, withAgentQuotas } from "@/storybook/fixtures/agent-quotas";
import { chatFixtures } from "@/storybook/fixtures/chat";
import { gatewayModelsHandler } from "@/storybook/fixtures/models";
import { shellFixtures } from "@/storybook/fixtures/shell";
import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraError, lunoraHandlers, lunoraPending } from "@/storybook/lunora";
import { StoryPage } from "@/storybook/page";

// A page loads its route chunk, then its data; with four browser projects running at once that can outlast a few seconds.
const PAGE_WAIT = { timeout: 15_000 } as const;

const handlers = (...own: ReturnType<typeof userFixtures>) => {
    return {
        gateway: gatewayModelsHandler(),
        lunora: lunoraHandlers(...userFixtures(), ...shellFixtures(), ...chatFixtures(), ...usageFixtures(), ...own),
    };
};

/**
 * The usage page at `/usage`: the real shortcut layout (the left rail with the usage box) around cost and tokens per day, maker
 * and model. A screen reader reads the table that follows the chart, and the numbers of a picked column.
 */
const meta = {
    args: {
        levels: [
            { id: "/_shortcut", route: ShortcutRoute },
            { path: "usage", route: UsageRoute },
        ],
        url: "/usage",
    },
    component: StoryPage,
    parameters: { layout: "fullscreen", msw: { handlers: handlers() }, persona: "pro" },
    title: "Pages/Usage",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Thirty days of cost: the total, the makers with their share, a column per day, the models, then skills and projects. */
export const Cost: Story = {
    play: async ({ canvas }) => {
        const chart = await canvas.findByRole("img", { name: "Cost per day" }, PAGE_WAIT);

        await expect(chart).toBeVisible();
        await expect(canvas.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
        await expect(canvas.getAllByText("Anthropic")[0]).toBeVisible();
        await expect(canvas.getByRole("table")).toBeInTheDocument();

        // The columns have to be there to see: a wrong scale leaves an empty chart that every other check passes.
        const columns = [...chart.querySelectorAll<SVGGraphicsElement>('[data-ts-key^="makers:"]')].map((column) => column.getBoundingClientRect());

        await expect(columns.length).toBeGreaterThan(20);
        await expect(Math.min(...columns.map((column) => column.width))).toBeGreaterThan(2);
        await expect(Math.max(...columns.map((column) => column.height))).toBeGreaterThan(60);
    },
};

/** The same window counted in tokens, input and output together. */
export const Tokens: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("tab", { name: "Tokens" }, PAGE_WAIT));
        // Followed by how it compares with the thirty days before.
        await expect(await canvas.findByText(/^tokens in \d+ requests · /, undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** The other columns step back from a picked one, and the numbers turn to that day. */
export const PickADay: Story = {
    play: async ({ canvas }) => {
        const chart = await canvas.findByRole("img", { name: "Cost per day" }, PAGE_WAIT);

        chart.focus();
        await userEvent.keyboard("{End}{ArrowLeft}");
        await expect(await canvas.findByText(/^Nov 4, 2026: \$\d/)).toHaveRole("status");
        await expect(canvas.getByText("Nov 4, 2026", { selector: "p" })).toBeVisible();
    },
};

/** Ninety days, a different period: a column is a week. */
export const NinetyDays: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "90 days" }, PAGE_WAIT));
        await expect(await canvas.findByRole("img", { name: "Cost per week" }, PAGE_WAIT)).toBeVisible();
    },
};

/** What is left of every limit, in the desktop app, where the coding agents' own plans are known. It has no period. */
export const Limits: Story = {
    beforeEach: withAgentQuotas(async () => AGENT_QUOTAS),
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("tab", { name: "Limits" }, PAGE_WAIT));

        const claude = within(await canvas.findByRole("region", { name: "Claude Code" }, PAGE_WAIT));

        await expect(claude.getByRole("meter", { name: "5-hour limit" })).toHaveAttribute("aria-valuetext", "14% left");
        await expect(claude.getByText("At this pace, empty by", { exact: false })).toBeVisible();

        // The mark stands where 40% of the five hours are still to come.
        const bar = claude.getByRole("meter", { name: "5-hour limit" });
        const mark = bar.parentElement?.querySelector('[data-slot="pace-mark"]')?.getBoundingClientRect();
        const { left, width } = bar.getBoundingClientRect();
        const fromStart = document.dir === "rtl" ? left + width - (mark?.right ?? 0) : (mark?.left ?? 0) - left;

        await expect(fromStart / width).toBeCloseTo(0.4, 1);
        await expect(within(canvas.getByRole("region", { name: "Codex on Build server" })).getByText("Limit reached")).toBeVisible();
        await expect(await canvas.findByRole("region", { name: "Daily limits" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.queryByRole("button", { name: "30 days" })).toBeNull();
    },
};

/** Hovering the usage box of the rail shows every limit in small; the box itself shows the tightest one and leads to the tab. */
export const LimitsWindow: Story = {
    beforeEach: withAgentQuotas(async () => AGENT_QUOTAS),
    play: async ({ canvas }) => {
        const box = await canvas.findByRole("link", { name: "0% Usage" }, PAGE_WAIT);

        await expect(box).toHaveAttribute("href", "/usage?view=limits");
        await userEvent.hover(box);

        const page = within(document.body);

        const today = await page.findByRole("region", { name: "Today" }, PAGE_WAIT);

        // The window fades in.
        await waitFor(() => expect(today).toBeVisible());
        await expect(within(page.getByRole("region", { name: "Claude Code" })).getByText("Resets in 2 hours")).toBeVisible();
    },
};

/** A Codex on this computer whose ChatGPT plan has resets: using one clears its limits, after a question of the desktop app. */
export const LimitsWithResets: Story = {
    beforeEach: withAgentQuotas(async () => AGENT_QUOTAS.map((quota) => (quota.id === "codex" ? { ...quota, place: undefined } : quota)), {
        resets: { list: async () => [{ expiresAt: ago(-12 * DAY), id: "codex", isOpen: false, label: "Codex", left: 2 }], spend: async () => "used" },
    }),
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("tab", { name: "Limits" }, PAGE_WAIT));

        const codex = within(await canvas.findByRole("region", { name: "Codex" }, PAGE_WAIT));

        await expect(await codex.findByText(/^2 resets left/, undefined, PAGE_WAIT)).toBeVisible();
        await userEvent.click(codex.getByRole("button", { name: "Use a reset" }));
        await expect(await within(document.body).findByText("Your limits are cleared.")).toBeInTheDocument();
    },
};

/** What the agents used on this computer, under the 5-hour limit, for a person who has the reading of their logs on. A Codex without a report has a place of its own. */
export const LimitsWithUse: Story = {
    args: { url: "/usage?view=limits" },
    beforeEach: withAgentQuotas(async () => AGENT_QUOTAS, { usageWindow: async () => AGENT_WINDOW_USE }),
    play: async ({ canvas }) => {
        const claude = within(await canvas.findByRole("region", { name: "Claude Code" }, PAGE_WAIT));

        await userEvent.click(
            await claude.findByRole("button", { name: "On this computer, in this window: 12.3M tokens, about $14 at list prices" }, PAGE_WAIT),
        );
        await expect(await claude.findByText("10.9M tokens")).toBeVisible();
        // The use changes nothing of what the plan says.
        await expect(claude.getByRole("meter", { name: "5-hour limit" })).toHaveAttribute("aria-valuetext", "14% left");

        const codex = within(await canvas.findByRole("region", { name: "Codex" }, PAGE_WAIT));

        await expect(codex.getByRole("button", { name: /^On this computer, since about .+ 2\.5M tokens, at least \$3\.46 at list prices$/ })).toBeVisible();
        await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    },
};

/** The same in a browser, which knows no agent's plan and says where to find it. */
export const LimitsInTheBrowser: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("tab", { name: "Limits" }, PAGE_WAIT));
        await expect(await canvas.findByRole("region", { name: "Daily limits" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByText(/^In the desktop app/)).toBeVisible();
    },
};

/** What coding agents used on two computers, also outside Neore: the tab is there only for a person with a computer that reports. */
export const CodingAgents: Story = {
    args: { url: "/usage?view=agents" },
    parameters: { msw: { handlers: handlers(...agentUsageFixtures({ reports: ["laptop", "desktop"] })) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("img", { name: "Cost per day" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("tab", { name: "Coding agents" })).toHaveAttribute("aria-selected", "true");
        await expect(canvas.getByText("Estimated at list prices, not what you paid.")).toBeVisible();
        await expect(canvas.getByText("Outside Neore")).toBeVisible();
        // The same model of two agents has a row for each.
        await expect(canvas.getAllByText("Claude Haiku 4.5")).toHaveLength(2);
        await expect(canvas.getByText(/^Pi · /)).toBeVisible();
        await expect(canvas.getByText(/^OpenCode · /)).toBeVisible();

        // On a phone too, every tab is inside the page and none is cut off.
        for (const tab of canvas.getAllByRole("tab")) {
            const { left, right } = tab.getBoundingClientRect();

            await expect(left).toBeGreaterThanOrEqual(0);
            await expect(right).toBeLessThanOrEqual(window.innerWidth);
            await expect(tab.scrollWidth).toBeLessThanOrEqual(tab.clientWidth);
        }
    },
};

/** The same in tokens, on one of the two computers. */
export const CodingAgentsOnOneOfTwo: Story = {
    args: CodingAgents.args,
    parameters: CodingAgents.parameters,
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("combobox", { name: "Computer" }, PAGE_WAIT));
        await userEvent.click(await within(document.body).findByRole("option", { name: "Studio desktop" }));
        await userEvent.click(canvas.getByRole("button", { name: "Tokens" }));
        await expect(await canvas.findByText(/read from the cache, which costs little/, undefined, PAGE_WAIT)).toBeVisible();
        await waitFor(() => expect(canvas.queryByText("gpt-6.2-sol")).toBeNull());
    },
};

/** One computer has no choice of computers. A model without a price makes every sum it is in a floor. */
export const CodingAgentsMissingPrice: Story = {
    args: CodingAgents.args,
    parameters: { msw: { handlers: handlers(...agentUsageFixtures({ isUnpriced: true, reports: ["laptop"] })) } },
    play: async ({ canvas }) => {
        const [total] = await canvas.findAllByText(/^At least \$/, undefined, PAGE_WAIT);

        await expect(total).toBeVisible();
        await expect(canvas.getAllByText("Price unknown")[0]).toBeVisible();
        await expect(canvas.queryByRole("combobox", { name: "Computer" })).toBeNull();
    },
};

/** More days than one answer holds: the page says from which one on it counts. */
export const CodingAgentsTruncated: Story = {
    args: CodingAgents.args,
    parameters: { msw: { handlers: handlers(...agentUsageFixtures({ reports: ["laptop", "desktop"], truncated: true })) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText(/^Days before Oct 25 are left out/, undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** An address that names the tab, for a person without a computer that reports: the costs, and no such tab. */
export const CodingAgentsWithoutComputer: Story = {
    args: CodingAgents.args,
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("tab", { name: "Cost" }, PAGE_WAIT)).toHaveAttribute("aria-selected", "true");
        await expect(canvas.queryByRole("tab", { name: "Coding agents" })).toBeNull();
    },
};

/** A person who has not used a model in the period. */
export const Nothing: Story = {
    parameters: { msw: { handlers: handlers(lunora(api.saas.usage_functions.getMyUsageByDay, { days: 30, rows: [], today: "2026-12-11" })) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByText("Nothing yet", undefined, PAGE_WAIT)).toBeVisible();
    },
};

export const Loading: Story = {
    parameters: { msw: { handlers: handlers(lunoraPending(api.saas.usage_functions.getMyUsageByDay)) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("tab", { name: "Cost" }, PAGE_WAIT)).toBeVisible();
    },
};

export const Failed: Story = {
    parameters: { msw: { handlers: handlers(lunoraError(api.saas.usage_functions.getMyUsageByDay, "INTERNAL", "boom")) } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Try again" }, { timeout: 20_000 })).toBeVisible();
    },
};
