import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent } from "storybook/test";

import { expectInPage, PHONE } from "@/storybook/play";

import WorkflowConflictNotice from "./workflow-conflict-notice";

const meta = {
    args: {
        conflicts: [{ id: "summary", kind: "edited", label: "Write the summary", theirsRemoved: false }],
        onChoose: fn(),
        onShow: fn(),
    },
    component: WorkflowConflictNotice,
    decorators: [
        (Story) => (
            <div className="w-[56rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: { layout: "centered" },
    title: "Workflow/Conflict notice",
} satisfies Meta<typeof WorkflowConflictNotice>;

export default meta;

type Story = StoryObj<typeof meta>;

/** A step changed in another tab while it was changed here: both choices, and nothing is lost until one is made. */
export const Changed: Story = {
    play: async ({ args, canvas }) => {
        await expect(canvas.getByRole("status")).toHaveTextContent("“Write the summary” was also changed somewhere else.");
        await userEvent.click(canvas.getByRole("button", { name: "Keep mine, for “Write the summary”" }));
        await expect(args.onChoose).toHaveBeenLastCalledWith("summary", "mine");
        await userEvent.click(canvas.getByRole("button", { name: "Use theirs, for “Write the summary”" }));
        await expect(args.onChoose).toHaveBeenLastCalledWith("summary", "theirs");
    },
};

/** The keyboard reaches every control in the order they read. */
export const ByKeyboard: Story = {
    play: async ({ args, canvas }) => {
        await userEvent.tab();
        await expect(canvas.getByRole("button", { name: "Show step" })).toHaveFocus();
        await userEvent.tab();
        await userEvent.keyboard("{Enter}");
        await expect(args.onChoose).toHaveBeenLastCalledWith("summary", "mine");
    },
};

export const SeveralSteps: Story = {
    args: {
        conflicts: [
            { id: "summary", kind: "edited", label: "Write the summary", theirsRemoved: false },
            { id: "cover", kind: "removed", label: "Cover image", theirsRemoved: false },
            {
                id: "notes",
                kind: "edited",
                label: "A step with a name long enough to need more than one line on a narrow screen, as names can be",
                theirsRemoved: true,
            },
            { id: "boxed", kind: "group", label: "Caption", theirsRemoved: false },
        ],
    },
    play: async ({ canvas }) => {
        await expect(canvas.getAllByRole("button", { name: /^Keep mine/u })).toHaveLength(4);
    },
};

/** On a phone the rows wrap and every button stays inside the page. */
export const OnAPhone: Story = {
    ...PHONE,
    args: SeveralSteps.args,
    play: async ({ canvas }) => {
        for (const button of canvas.getAllByRole("button")) {
            await expectInPage(button);
        }
    },
};

/** Nothing to choose: the live region is there, empty. */
export const Nothing: Story = {
    args: { conflicts: [] },
    play: async ({ canvas }) => {
        await expect(canvas.getByRole("status")).toBeEmptyDOMElement();
    },
};
