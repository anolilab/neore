import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import NotFound from "@/components/not-found";
import { StoryPage } from "@/storybook/page";

/** An address without a page: the beam draws the number, and the ways out are under it. */
const meta = {
    args: { levels: [{ component: NotFound, path: "/nothing" }], url: "/nothing" },
    component: StoryPage,
    parameters: { layout: "fullscreen", persona: "signed-out" },
    title: "Pages/Not found",
} satisfies Meta<typeof StoryPage>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Page: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("heading", { level: 1, name: "There is no page here" }, { timeout: 15_000 })).toBeVisible();
        await expect(canvas.getByRole("link", { name: "Main page" })).toHaveAttribute("href", "/");
    },
};
