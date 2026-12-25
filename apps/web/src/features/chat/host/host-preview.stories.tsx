import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

import { SharedPreviewCard } from "./host-preview";

const HOUR = 3_600_000;

const meta = {
    args: { share: { port: 5173, seenAt: Date.now(), until: Date.now() + HOUR }, threadId: "thread_preview" },
    component: SharedPreviewCard,
    decorators: [
        (Story) => (
            <div className="w-[44rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: {
        layout: "centered",
        msw: { handlers: { lunora: lunoraHandlers(...userFixtures(), lunora(api.acp.preview.openPreviewView, { open: false } as never)) } },
    },
    title: "Chat/Shared preview",
} satisfies Meta<typeof SharedPreviewCard>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A dev server of the person's own computer, before they look at it. */
export const Shared: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("button", { name: "Open in a new tab" })).toBeVisible();
    },
};

/** The computer sleeps or lost its network. */
export const Silent: Story = { args: { share: { port: 5173, seenAt: Date.now() - HOUR, until: Date.now() + HOUR } } };

/** The share ended between the click and the answer. */
export const Refused: Story = {
    play: async ({ canvas, userEvent }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Show here" }));
        await expect(await canvas.findByRole("alert")).toHaveTextContent("could not be opened");
    },
};
