import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor } from "storybook/test";

import { Route as ShortcutRoute } from "@/routes/_shortcut";
import { Route as UsageRoute } from "@/routes/_shortcut/usage";
import { usageFixtures } from "@/storybook/fixtures/account";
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
 * and model. The page draws its charts on canvases, so a screen reader reads the table beside each.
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

/** Thirty days of cost: the total, the makers with their share, the dotted split per day, the models, then skills and projects. */
export const Cost: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("slider", { name: "Day" }, PAGE_WAIT)).toBeVisible();
        await expect(canvas.getByRole("heading", { name: "Usage", level: 1 })).toBeVisible();
        await expect(canvas.getAllByText("Anthropic")[0]).toBeVisible();
        await expect(canvas.getByRole("table")).toBeInTheDocument();
        await expect(canvas.getByRole("link", { name: "Budget alerts" })).toHaveAttribute("href", "/dashboard/settings/usage");
    },
};

/** The same window counted in tokens, input and output together. */
export const Tokens: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("tab", { name: "Tokens" }, PAGE_WAIT));
        await expect(await canvas.findByText(/^tokens in \d+ requests$/, undefined, PAGE_WAIT)).toBeVisible();
    },
};

/** A pointer or the arrow keys pick a day, and the tooltip reads like the table. */
export const PickADay: Story = {
    play: async ({ canvas }) => {
        const slider = await canvas.findByRole("slider", { name: "Day" }, PAGE_WAIT);

        slider.focus();
        // Focus picks the last day first; the arrow steps back from there.
        await waitFor(() => expect(slider.getAttribute("aria-valuenow")).toBe(slider.getAttribute("aria-valuemax")));

        const last = Number(slider.getAttribute("aria-valuemax"));

        await userEvent.keyboard("{ArrowLeft}");
        await expect(slider).toHaveAttribute("aria-valuenow", String(last - 1));
        await expect(slider.getAttribute("aria-valuetext")).toMatch(/^[A-Z][a-z]{2} \d+, 2026: \$/);
    },
};

/** Ninety days, a different period; the makers keep their colours. */
export const NinetyDays: Story = {
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "90 days" }, PAGE_WAIT));
        await waitFor(async () => {
            const slider = await canvas.findByRole("slider", { name: "Day" });

            await expect(Number(slider.getAttribute("aria-valuemax"))).toBeGreaterThan(80);
        }, PAGE_WAIT);
    },
};

/** A person who has not used a model in the period. */
export const Nothing: Story = {
    parameters: { msw: { handlers: handlers(lunora(api.saas.usage_functions.getMyUsageByDay, { days: 30, rows: [] })) } },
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
