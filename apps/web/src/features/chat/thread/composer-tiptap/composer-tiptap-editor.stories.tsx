import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, waitFor } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunoraHandlers } from "@/storybook/lunora";

import { ComposerTiptapEditor } from "./composer-tiptap-editor";

const hintIn = (canvasElement: HTMLElement): CSSStyleDeclaration | null => {
    const line = canvasElement.querySelector(":scope .is-editor-empty");

    return line && getComputedStyle(line, "::before");
};

const meta = {
    args: { onChange: fn(), onSubmit: fn(), placeholder: "Ask me anything...", value: "" },
    component: ComposerTiptapEditor,
    parameters: { msw: { handlers: { lunora: lunoraHandlers(...userFixtures()) } } },
    title: "Chat/Composer editor",
} satisfies Meta<typeof ComposerTiptapEditor>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Empty, the box says what to write. */
export const Hint: Story = {
    play: async ({ canvasElement }) => {
        await waitFor(() => expect(hintIn(canvasElement)?.content).toBe('"Ask me anything..."'));
        await expect(hintIn(canvasElement)?.display).not.toBe("none");
    },
};

/** A suggested prompt stands where the hint does, so the hint gives way. */
export const SuggestedPrompt: Story = {
    args: { nextPromptScope: "thread", nextPromptSuggestion: "Compare the two plans in a table" },
    play: async ({ canvas, canvasElement }) => {
        await expect(await canvas.findByText("Compare the two plans in a table", { selector: ".composer-ghost-text" })).toBeVisible();
        await waitFor(() => expect(hintIn(canvasElement)?.display).toBe("none"));
    },
};
