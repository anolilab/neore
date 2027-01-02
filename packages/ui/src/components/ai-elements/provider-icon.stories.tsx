import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import { ProviderIcon } from "./provider-icon";

const meta: Meta<typeof ProviderIcon> = {
    args: { provider: "Anthropic", providerIcon: "anthropic" },
    component: ProviderIcon,
    title: "Chat/ProviderIcon",
};

export default meta;

type Story = StoryObj<typeof meta>;

/** The logo brings the sheet it is drawn from. */
export const Default: Story = {
    play: async ({ canvasElement }) => {
        const logo = canvasElement.querySelector<SVGUseElement>("use");

        await expect(document.querySelector(logo?.getAttribute("href") ?? "none")?.tagName).toBe("symbol");
        await expect(logo?.getBoundingClientRect().width).toBeGreaterThan(0);
    },
};

export const Large: Story = { args: { className: "size-12" } };

export const NoIcon: Story = {
    args: { providerIcon: null },
    // The initials are drawn, not text: inside a control named after the model, text would be visible content missing from its name.
    play: async ({ canvas, canvasElement }) => {
        const initials = canvasElement.querySelector<HTMLElement>("[data-initials]");

        if (!initials) {
            throw new Error("The badge has no initials");
        }

        // Shown, not only generated: hidden styling on the badge or a parent fails here.
        await expect(initials).toBeVisible();
        await expect(getComputedStyle(initials, "::before").content).toBe('"AN"');
        await expect(canvas.queryByText("AN")).toBeNull();
    },
};

export const UnknownIcon: Story = { args: { provider: "Acme", providerIcon: "not-a-provider" } };

export const Several: Story = {
    render: () => (
        <div className="flex gap-3">
            {["anthropic", "openai", "google", "xai"].map((name) => (
                <ProviderIcon className="size-8" key={name} provider={name} providerIcon={name} />
            ))}
        </div>
    ),
};
