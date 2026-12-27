import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent } from "storybook/test";

import Composer from "./composer";

const meta: Meta<typeof Composer> = {
    args: { onSend: fn() },
    component: Composer,
    decorators: [
        (Story) => (
            <div className="max-w-2xl">
                <Story />
            </div>
        ),
    ],
    title: "Chat/Composer",
};

export default meta;

type Story = StoryObj<typeof meta>;

/** Enter sends the trimmed text; Shift+Enter adds a line. */
export const Default: Story = {
    play: async ({ args, canvas }) => {
        const input = canvas.getByRole("textbox", { name: "Message input" });
        const send = canvas.getByRole("button", { name: "Send message" });

        await expect(send).toBeDisabled();
        await userEvent.type(input, "  Summarize the design doc{Shift>}{Enter}{/Shift}with action items  ");
        await expect(send).toBeEnabled();
        await userEvent.keyboard("{Enter}");
        await expect(args.onSend).toHaveBeenCalledWith("Summarize the design doc\nwith action items");
        await expect(input).toHaveValue("");
    },
};

export const SendWithButton: Story = {
    play: async ({ args, canvas }) => {
        await userEvent.type(canvas.getByRole("textbox", { name: "Message input" }), "Hello");
        await userEvent.click(canvas.getByRole("button", { name: "Send message" }));
        await expect(args.onSend).toHaveBeenCalledOnce();
    },
};

export const CustomPlaceholder: Story = { args: { placeholder: "Ask about this page..." } };

/** A draft loaded from outside fills the input and takes focus. */
export const WithDraft: Story = {
    args: { draft: { id: 1, text: "Explain how the retry policy works" } },
    play: async ({ canvas }) => {
        const input = canvas.getByRole("textbox", { name: "Message input" });

        await expect(input).toHaveValue("Explain how the retry policy works");
        await expect(input).toHaveFocus();
    },
};

/** While a reply runs the tray shows Replying and Stop; the field stays usable, sending waits. */
export const Streaming: Story = {
    args: { isStreaming: true, onStop: fn() },
    play: async ({ args, canvas }) => {
        const input = canvas.getByRole("textbox", { name: "Message input" });

        await expect(input).toBeEnabled();
        await userEvent.type(input, "Next question{Enter}");
        await expect(args.onSend).not.toHaveBeenCalled();
        await expect(input).toHaveValue("Next question");
        await expect(canvas.getByRole("button", { name: "Send message" })).toBeDisabled();
        await userEvent.click(canvas.getByRole("button", { name: "Stop" }));
        await expect(args.onStop).toHaveBeenCalledOnce();
    },
};

/** A Stop is out: the control waits for its answer. */
export const Stopping: Story = {
    args: { isStopping: true, isStreaming: true, onStop: fn() },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("button", { name: "Stop" })).toHaveAttribute("aria-disabled", "true");
    },
};

/** A page is being read: sending waits, nothing is cleared, and there is no sign of a reply. */
export const SendBlocked: Story = {
    args: { isSendBlocked: true },
    play: async ({ args, canvas }) => {
        const input = canvas.getByRole("textbox", { name: "Message input" });

        await userEvent.type(input, "Second question{Enter}");
        await expect(args.onSend).not.toHaveBeenCalled();
        await expect(input).toHaveValue("Second question");
        await expect(canvas.queryByText("Replying")).toBeNull();
    },
};

/** A failed send's text goes in front of what was typed since. */
export const RestoredDraft: Story = {
    args: { draft: { id: 2, keepTyped: true, text: "Failed question" }, initialText: "Typed since" },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("textbox", { name: "Message input" })).toHaveValue("Failed question\nTyped since");
    },
};

export const Disabled: Story = { args: { disabled: true } };

/** The card holds what goes along; the tray's bottom edge holds how it is answered. */
export const WithCardAndStrip: Story = {
    args: {
        cardSlot: (
            <div className="p-2 pb-0">
                <p className="border-border rounded-xl border px-3 py-2 text-xs font-semibold">Retry policies in distributed systems</p>
            </div>
        ),
        strip: <span className="text-muted-foreground px-2.5 text-xs">Claude Sonnet 4.5</span>,
    },
    decorators: [
        (Story) => (
            <div className="w-[360px]">
                <Story />
            </div>
        ),
    ],
};
