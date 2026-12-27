import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import { Meter } from "./meter";

const meta = {
    args: { "aria-label": "Share of the cost", value: 74 },
    component: Meter,
    decorators: [
        (Story) => (
            <div className="w-80">
                <Story />
            </div>
        ),
    ],
    title: "UI/Meter",
} satisfies Meta<typeof Meter>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("meter", { name: "Share of the cost" })).toHaveAttribute("aria-valuenow", "74");
    },
};

/** From nothing to all of it, in ink and in the colours of a limit that is nearly used up. */
export const Steps: Story = {
    render: () => (
        <div className="grid gap-3">
            {[0, 3, 18, 40, 82, 100].map((value) => (
                <Meter aria-label={`${String(value)}%`} key={value} value={value} />
            ))}
            <Meter aria-label="Nearly used up" indicatorClassName="bg-warning" value={91} />
            <Meter aria-label="Used up" indicatorClassName="bg-destructive" value={100} />
        </div>
    ),
};
