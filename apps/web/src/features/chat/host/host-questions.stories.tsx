import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect } from "storybook/test";

import { userFixtures } from "@/storybook/fixtures/user";
import { lunora, lunoraHandlers } from "@/storybook/lunora";

import HostQuestions from "./host-questions";

const now = Date.now();
const WAIT = { expiresAt: now + 28 * 60_000, now };
const FIELDS = [{ id: "f0", kind: "text", label: "Branch name", required: true }];
const SECOND = [
    { choices: ["Postgres", "SQLite"], id: "f0", kind: "choice", label: "Database", required: true },
    { id: "f1", kind: "integer", label: "Retries", max: 5, min: 1, required: false },
];

const meta = {
    args: { agent: "Claude Code", running: true, threadId: "thread_questions", unlockProof: undefined },
    component: HostQuestions,
    decorators: [
        (Story) => (
            <div className="w-[34rem] max-w-full">
                <Story />
            </div>
        ),
    ],
    parameters: {
        layout: "centered",
        msw: {
            handlers: {
                lunora: lunoraHandlers(
                    ...userFixtures(),
                    lunora(api.acp.questions.getHostQuestions, [
                        { ...WAIT, fields: FIELDS, message: "Which branch should I use?", requestId: "q1" },
                        { ...WAIT, fields: SECOND, message: "Which database, and how many retries?", requestId: "q2" },
                    ] as never),
                ),
            },
        },
    },
    title: "Chat/Host questions",
} satisfies Meta<typeof HostQuestions>;

export default meta;

type Story = StoryObj<typeof meta>;

/** Two cards to answer at once. A question that ended, or that the computer refused, is not here: the turn's saved reply shows it. */
export const Waiting: Story = {
    play: async ({ canvas }) => {
        await expect(await canvas.findAllByText("Claude Code has a question")).toHaveLength(2);
        await expect(canvas.getAllByRole("button", { name: "Send answer" })).toHaveLength(2);
        await expect(canvas.queryByText(/asked for a secret/u)).toBeNull();
    },
};
