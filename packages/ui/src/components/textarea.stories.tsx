import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent } from "storybook/test";

import { Textarea } from "./textarea";

const meta = {
    args: { "aria-label": "Message", placeholder: "Write a message" },
    argTypes: { size: { control: "inline-radio", options: ["sm", "default", "lg"] } },
    component: Textarea,
    decorators: [
        (Story) => (
            <div className="w-80">
                <Story />
            </div>
        ),
    ],
    title: "UI/Textarea",
} satisfies Meta<typeof Textarea>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Default: Story = {
    play: async ({ canvas }) => {
        const field = canvas.getByRole("textbox", { name: "Message" });

        await userEvent.type(field, "Hello there");
        await expect(field).toHaveValue("Hello there");
        // Resizable vertically unless the caller says otherwise.
        await expect(getComputedStyle(field).resize).toBe("vertical");
    },
};

/** A `resize-none` passed to the component reaches the field, not only its wrapper: no resize grip. */
export const NoResize: Story = {
    args: { className: "resize-none" },
    play: async ({ canvas }) => {
        await expect(getComputedStyle(canvas.getByRole("textbox", { name: "Message" })).resize).toBe("none");
    },
};

export const Small: Story = { args: { size: "sm" } };

export const Large: Story = { args: { size: "lg" } };

export const Disabled: Story = { args: { defaultValue: "Locked content", disabled: true } };

export const Invalid: Story = { args: { "aria-invalid": true, defaultValue: "Too short" } };

export const Expandable: Story = {
    args: { defaultValue: "A long note that can be opened in a larger editor.", expandable: true, expandableDialogTitle: "Edit message" },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("button", { name: "Expand textarea" })).toBeVisible();
        // It opens a larger editor instead of resizing in place.
        await expect(getComputedStyle(canvas.getByRole("textbox", { name: "Message" })).resize).toBe("none");
    },
};

/** An overflow class from the caller must not turn the expandable field's outer box into a resizable one. */
export const ExpandableWithOverflow: Story = {
    args: {
        className: "overflow-auto",
        defaultValue: "A long note that can be opened in a larger editor.",
        expandable: true,
        expandableDialogTitle: "Edit message",
    },
    play: async ({ canvas }) => {
        const field = canvas.getByRole("textbox", { name: "Message" });

        await expect(getComputedStyle(field).resize).toBe("none");
        await expect(getComputedStyle(field.parentElement as HTMLElement).resize).toBe("none");
    },
};
