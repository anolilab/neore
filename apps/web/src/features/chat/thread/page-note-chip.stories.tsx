import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";

import { samplePageNote } from "@/features/chat/core/utils/page-note.test-kit";

import PageNoteChip from "./page-note-chip";

const meta = {
    args: { note: samplePageNote(1) },
    component: PageNoteChip,
} satisfies Meta<typeof PageNoteChip>;

export default meta;

type Story = StoryObj<typeof meta>;

export const Closed: Story = {};

/** The chips of three notes, as under their pictures in the message box; the second is open. */
export const ThreeNotes: Story = {
    render: () => (
        <div className="flex flex-wrap items-start gap-2">
            <PageNoteChip note={samplePageNote(1)} />
            <PageNoteChip note={samplePageNote(2, { name: "", role: "generic", tag: "div", text: "Total including delivery to the address above" })} />
            <PageNoteChip
                note={samplePageNote(3, { frameSite: "https://pay.example", kind: "area", name: "Card number", role: "textbox", tag: "input", text: "" })}
            />
        </div>
    ),
    play: async ({ canvasElement }) => {
        const second = within(canvasElement).getByRole("button", { name: /^Note 2:/ });

        await userEvent.click(second);

        await expect(second).toHaveAttribute("aria-expanded", "true");
    },
};
