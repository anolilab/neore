import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen } from "storybook/test";

import MoveNoteLine from "./move-note";

const meta = {
    component: MoveNoteLine,
    decorators: [
        (Story) => (
            <div className="w-[min(36rem,92vw)]">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "centered" },
    title: "Chat/Move note",
} satisfies Meta<typeof MoveNoteLine>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Moved: Story = {
    args: { note: { branch: "neore/ab12cd34", copied: 7, outcome: "moved" } },
    play: async () => {
        await expect(await screen.findByRole("separator", { name: /7 changes were carried over\. Your project folder stays as it is/u })).toBeVisible();
    },
};

export const MovedOneChange: Story = { args: { note: { branch: "neore/ab12cd34", copied: 1, outcome: "moved" } } };

export const MovedNoChanges: Story = { args: { note: { branch: "neore/ab12cd34", copied: 0, outcome: "moved" } } };

export const MoveFailed: Story = {
    args: { note: { outcome: "failed" } },
    play: async () => {
        await expect(await screen.findByRole("separator", { name: "This chat could not move and stays in the project folder." })).toBeVisible();
    },
};

export const MoveFailedWithBranch: Story = {
    args: { note: { branch: "neore/ab12cd34", outcome: "failed" } },
    play: async () => {
        await expect(await screen.findByRole("separator", { name: /The worktree it made is still there, on neore\/ab12cd34/u })).toBeVisible();
    },
};
