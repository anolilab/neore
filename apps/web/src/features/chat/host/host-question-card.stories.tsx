import type { HostQuestionField } from "@neore/backend/acp/question-answers";
import type { Decorator, Meta, StoryObj } from "@storybook/react-vite";
import { expect, fn, userEvent, within } from "storybook/test";

import HostQuestionCard from "./host-question-card";

const LONG =
    "I found three places that read the old setting, two of them in generated code. Before I change anything, tell me which of them I may edit, and whether the branch should keep the old name for a release or be renamed at once. ".repeat(
        3,
    );

const FIELDS: HostQuestionField[] = [
    { description: "Letters, digits and dashes", id: "f0", kind: "text", label: "Branch name", required: true },
    { choices: ["Rename now", "Keep the old name for one release"], id: "f1", kind: "choice", label: "What to do with the old name", required: true },
    { default: true, id: "f2", kind: "boolean", label: "Run the tests afterwards", required: false },
    { choices: ["web", "backend", "desktop", "mobile"], id: "f3", kind: "multi_choice", label: "Packages to touch", max: 3, required: false },
    { id: "f4", kind: "integer", label: "Retries", max: 5, min: 1, required: false },
    { format: "email", id: "f5", kind: "text", label: "Who to tell", required: false },
    { format: "date", id: "f6", kind: "text", label: "Release date", required: false },
];

const manyFields: HostQuestionField[] = Array.from(
    { length: 10 },
    (_unused, index) =>
        ({ id: `f${String(index)}`, kind: "text", label: `Question number ${String(index + 1)}`, required: index % 2 === 0 }) satisfies HostQuestionField,
);

/** One list around the card, as the thread has it; a story names its width in `parameters.width`. */
const inList: Decorator = (Story, { parameters }) => (
    <ul className="max-w-full" style={{ width: typeof parameters.width === "string" ? parameters.width : "34rem" }}>
        <Story />
    </ul>
);

const meta = {
    args: {
        agent: "Claude Code",
        onAnswer: fn(),
        onDecline: fn(),
        question: { fields: FIELDS, message: "Which branch should I use for this change?", requestId: "q1" },
        send: "idle",
        until: Date.now() + 28 * 60_000,
    },
    component: HostQuestionCard,
    decorators: [inList],
    parameters: { layout: "centered" },
    title: "Chat/Host question",
} satisfies Meta<typeof HostQuestionCard>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Every kind of control: text with a description, a choice, a yes or no with its default, picks with a limit, a whole number, an email and a date. */
export const Default: Story = {
    play: async ({ args, canvas }) => {
        await expect(canvas.getByText("Claude Code has a question")).toBeVisible();

        await userEvent.type(canvas.getByLabelText(/Branch name/u), "feature/rename");
        await userEvent.click(canvas.getByLabelText("Rename now"));
        await userEvent.click(canvas.getByRole("button", { name: "Send answer" }));

        await expect(args.onAnswer).toHaveBeenCalledWith([
            { id: "f0", value: "feature/rename" },
            { id: "f1", value: [0] },
            { id: "f2", value: true },
        ]);
    },
};

/** Submitting with a required field empty and a number out of range: each error sits by its control and focus goes to the first. */
export const WithErrors: Story = {
    play: async ({ args, canvas }) => {
        await userEvent.type(canvas.getByLabelText(/Retries/u), "9");
        await userEvent.click(canvas.getByRole("button", { name: "Send answer" }));

        await expect(args.onAnswer).not.toHaveBeenCalled();
        await expect(canvas.getAllByRole("alert")).toHaveLength(3);
        await expect(canvas.getByLabelText(/Branch name/u)).toHaveFocus();
    },
};

/** The press is on its way: nothing can be edited or pressed again. */
export const Sending: Story = { args: { send: "sending" } };

/** The backend took the answer; the computer has not yet said it reached the agent. */
export const Sent: Story = { args: { send: "sent" } };

/** A send that failed: the reason is shown and what was typed stays. */
export const FailedSend: Story = {
    args: { failure: "Your computer is offline. Open Neore on it and try again." },
    play: async ({ canvas }) => {
        await userEvent.type(canvas.getByLabelText(/Branch name/u), "keep-me");
        await expect(within(canvas.getByRole("group", { name: "Claude Code has a question" })).getByText(/offline/u)).toBeVisible();
        await expect(canvas.getByLabelText(/Branch name/u)).toHaveValue("keep-me");
    },
};

/** The last minutes before the computer stops waiting: the time left becomes a warning. */
export const EndsSoon: Story = { args: { until: Date.now() + 4 * 60_000 } };

/** The time is up and the computer has not yet said the question ended. */
export const TimeIsUp: Story = { args: { until: 0 } };

/** A long message, long labels and long choices wrap; the agent's Markdown stays plain text. */
export const LongText: Story = {
    args: {
        question: {
            fields: [
                {
                    choices: ["Edit all three, including the generated files, and regenerate them afterwards", "Only the two that are not generated"],
                    id: "f0",
                    kind: "choice",
                    label: LONG.slice(0, 160),
                    required: true,
                },
                { id: "f1", kind: "text", label: "Anything else I should know before I start, as a short note", required: false },
            ],
            message: `${LONG} **bold** [a link](https://example.com)`,
            requestId: "q2",
        },
    },
};

/** The most a form can hold: ten fields. */
export const TenFields: Story = { args: { question: { fields: manyFields, message: "A few details first.", requestId: "q3" } } };

/** On a 320 px phone. */
export const Narrow: Story = { parameters: { width: "320px" } };
