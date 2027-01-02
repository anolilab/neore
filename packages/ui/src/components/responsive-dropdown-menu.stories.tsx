import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, screen, userEvent } from "storybook/test";

import { Button } from "./button";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuShortcut,
    DropdownMenuTrigger,
} from "./responsive-dropdown-menu";

/** A positioned menu on wide screens and a bottom sheet below 768 px; the Mobile viewport shows the sheet. */
const meta: Meta<typeof DropdownMenu> = {
    args: { onOpenChange: fn(), open: true },
    component: DropdownMenu,
    decorators: [
        (Story) => (
            <div className="min-h-72">
                <Story />
            </div>
        ),
    ],
    render: (args) => (
        <DropdownMenu {...args}>
            <DropdownMenuTrigger render={<Button variant="outline">Chat actions</Button>} />
            <DropdownMenuContent>
                <DropdownMenuGroup>
                    <DropdownMenuLabel>Chat</DropdownMenuLabel>
                    <DropdownMenuItem>
                        Rename
                        <DropdownMenuShortcut>F2</DropdownMenuShortcut>
                    </DropdownMenuItem>
                    <DropdownMenuItem>Pin</DropdownMenuItem>
                    <DropdownMenuItem disabled>Export</DropdownMenuItem>
                </DropdownMenuGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    ),
    title: "UI/Responsive dropdown menu",
};

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {};

/** On the sheet too, the trigger keeps the text and the state given beside `render`. */
export const PhoneTextAsChildren: Story = {
    args: { open: undefined },
    globals: { viewport: { isRotated: false, value: "mobile" } },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("button", { name: "Team actions" })).toBeDisabled();
        await userEvent.click(canvas.getByRole("button", { name: "Chat actions" }));
        await expect(await screen.findByText("Rename")).toBeInTheDocument();
    },
    render: (args) => (
        <>
            <DropdownMenu {...args}>
                <DropdownMenuTrigger render={<Button variant="outline" />}>Chat actions</DropdownMenuTrigger>
                <DropdownMenuContent>
                    <DropdownMenuItem>Rename</DropdownMenuItem>
                </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
                <DropdownMenuTrigger disabled render={<Button variant="outline">Team actions</Button>} />
            </DropdownMenu>
        </>
    ),
};

export const OpensFromTrigger: Story = {
    args: { open: undefined },
    play: async ({ canvas }) => {
        await userEvent.click(canvas.getByRole("button", { name: "Chat actions" }));
        await expect(await screen.findByRole("menuitem", { name: /Rename/ })).toBeInTheDocument();
    },
};

export const WithCheckboxAndRadioItems: Story = {
    render: (args) => (
        <DropdownMenu {...args}>
            <DropdownMenuTrigger render={<Button variant="outline">View</Button>} />
            <DropdownMenuContent>
                <DropdownMenuCheckboxItem defaultChecked>Show timestamps</DropdownMenuCheckboxItem>
                <DropdownMenuSeparator />
                <DropdownMenuRadioGroup defaultValue="comfortable">
                    <DropdownMenuRadioItem value="comfortable">Comfortable</DropdownMenuRadioItem>
                    <DropdownMenuRadioItem value="compact">Compact</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
            </DropdownMenuContent>
        </DropdownMenu>
    ),
};

/** The sheet says the same of its items as the menu does. */
export const PhoneCheckboxAndRadioItems: Story = {
    ...WithCheckboxAndRadioItems,
    globals: { viewport: { isRotated: false, value: "mobile" } },
};
