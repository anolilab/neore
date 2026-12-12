import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent } from "storybook/test";

import type { ChatMinimapSide } from "./chat-minimap";
import { ChatMinimap, ChatMinimapItem } from "./chat-minimap";

const TURNS = [
    { description: "Today, 9:02 AM", title: "How do I rotate the signing key without downtime?" },
    { description: "Today, 9:14 AM", title: "Show me the migration for the new column" },
    { description: "Today, 11:40 AM", title: "Why does the build fail on the second run?" },
    { description: "Today, 11:52 AM", title: "Add a test for the retry path" },
    { description: "Today, 2:05 PM", title: "Summarise the thread so far" },
];

const Rail = ({ active, side }: { active: number; side: ChatMinimapSide }) => (
    <ChatMinimap aria-label="Turns in this conversation" side={side}>
        {TURNS.map((turn, index) => (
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

export const CurrentTurnIsMarked: Story = {
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("button", { current: "location" })).toHaveAccessibleName(/turn 3/);
    },
};

export const PreviewOnHover: Story = {
    play: async ({ canvas }) => {
        await userEvent.hover(canvas.getByRole("button", { name: /turn 2/ }));
        await expect(await screen.findByText("Today, 9:14 AM")).toBeInTheDocument();
    },
};

export const PreviewOnKeyboardFocus: Story = {
    play: async ({ canvas }) => {
        await userEvent.tab();
        await expect(canvas.getByRole("button", { name: /turn 1/ })).toHaveFocus();
        await expect(await screen.findByText("Today, 9:02 AM")).toBeInTheDocument();
    },
};
