import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor } from "storybook/test";

import type { ChatMinimapSide } from "./chat-minimap";
import { ChatMinimap, ChatMinimapItem } from "./chat-minimap";

const TURNS = [
    { description: "Today, 9:02 AM", title: "How do I rotate the signing key without downtime?" },
    { description: "Today, 9:14 AM", title: "Show me the migration for the new column" },
    { description: "Today, 11:40 AM", title: "Why does the build fail on the second run?" },
    { description: "Today, 11:52 AM", title: "Add a test for the retry path" },
    { description: "Today, 2:05 PM", title: "Summarise the thread so far" },
];

const LONG_TURNS = Array.from({ length: 40 }, (_, index) => {
    return { description: `Day ${index + 1}`, title: `Question ${index + 1} in a long conversation` };
});

const Rail = ({ active, className, side, turns = TURNS }: { active: number; className?: string; side: ChatMinimapSide; turns?: typeof TURNS }) => (
    <ChatMinimap aria-label="Turns in this conversation" className={className} side={side}>
        {turns.map((turn, index) => (
            <ChatMinimapItem
                active={index === active}
                aria-label={`Go to turn ${index + 1}: ${turn.title}`}
                description={turn.description}
                key={turn.title}
                title={turn.title}
            />
        ))}
    </ChatMinimap>
);

const meta = {
    args: { active: 2, side: "left" },
    argTypes: { side: { control: "inline-radio", options: ["left", "right"] } },
    component: Rail,
    decorators: [
        (Story) => (
            <div className="flex min-h-64 items-start justify-center pt-4 pl-72">
                <Story />
            </div>
        ),
    ],
    title: "UI/Chat minimap",
} satisfies Meta<typeof Rail>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const OpensOnTheRight: Story = {
    args: { side: "right" },
    decorators: [
        (Story) => (
            <div className="pr-72">
                <Story />
            </div>
        ),
    ],
};

/** Scrolls inside its own height: the ticks keep their width beside the scrollbar and a focused tick's ring is not clipped. */
export const LongConversation: Story = { args: { active: 20, className: "max-h-64", turns: LONG_TURNS } };

export const CurrentTurnIsMarked: Story = {
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("button", { current: "location" })).toHaveAccessibleName(/turn 3/);
    },
};

export const PreviewOnHover: Story = {
    play: async ({ canvas }) => {
        await userEvent.hover(canvas.getByRole("button", { name: /turn 2/ }));
        await waitFor(() => expect(screen.getByText("Show me the migration for the new column")).toBeVisible());
    },
};

export const PreviewOnKeyboardFocus: Story = {
    play: async ({ canvas }) => {
        await userEvent.tab();
        await expect(canvas.getByRole("button", { name: /turn 1/ })).toHaveFocus();
        await waitFor(() => expect(screen.getByText("How do I rotate the signing key without downtime?")).toBeVisible());
    },
};
