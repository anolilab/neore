import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import HostFileOverlap from "./host-file-overlap";

const HOUR = 60 * 60_000;

const meta = {
    component: HostFileOverlap,
    decorators: [
        (Story) => (
            <div className="w-[34rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    title: "Chat/Host/File overlap",
} satisfies Meta<typeof HostFileOverlap>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Another chat changed two of the same files, and a locked one changed more than are named. */
export const TwoChats: Story = {
    args: {
        overlaps: [
            { files: ["src/billing/worker.ts", "src/billing/invoice.ts"], threadId: "thread-2", title: "Fix the invoice rounding", until: Date.now() + HOUR },
            {
                files: ["README.md", "package.json", "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
                isLocked: true,
                threadId: "thread-3",
                until: Date.now() + HOUR,
            },
        ],
        threadId: "thread-1",
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("link", { name: "Fix the invoice rounding" })).toBeVisible();
        await expect(canvas.getByRole("link", { name: "Locked chat" })).toBeVisible();
    },
};
