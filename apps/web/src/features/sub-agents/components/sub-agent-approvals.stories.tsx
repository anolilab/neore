import type { ArgsOf, ReturnOf } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, screen, userEvent, waitFor, within } from "storybook/test";

import { ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import { userFixtures } from "@/storybook/fixtures/user";
import type { LunoraFixture } from "@/storybook/lunora";
import { lunora, lunoraError, lunoraHandlers, lunoraPending } from "@/storybook/lunora";
import { transitionsEnded } from "@/storybook/play";

import SubAgentApprovals from "./sub-agent-approvals";

type Request = ReturnOf<typeof api.sub_agents.functions.listSubAgentApprovals>["requests"][number];

const RUN_ID = "run-1" as Request["runId"];
const CHILD_ID = "thread-child" as Request["childThreadId"];

const REQUEST: Request = {
    alwaysRefused: false,
    approvalId: "approval-1",
    childThreadId: CHILD_ID,
    input: JSON.stringify({ path: "/projects/old.txt" }, null, 2),
    hidesText: false,
    omittedCharacters: 0,
    othersOpen: 0,
    question: null,
    runId: RUN_ID,
    server: "Files",
    skillSlug: "tidy",
    toolName: "delete",
};

/** A child's own question, as the list sends it: whole, with choices, and no tool to approve. */
const QUESTION: Request = {
    ...REQUEST,
    approvalId: "approval-question",
    input: "",
    question: { choices: ["Staging", "Production"], question: "Which environment should I clean up?" },
    server: null,
    toolName: "askUser",
};

/** What the answers sent, to check they go to the child's thread. */
const answers: ArgsOf<typeof api.chat.tool_permissions.respondToToolApproval>[] = [];

/** What the question's answers sent: they too go to the child's thread, through `answerAskUser`. */
const questionAnswers: ArgsOf<typeof api.chat.ask_user.answerAskUser>[] = [];

const handlers = (...fixtures: LunoraFixture[]) =>
    lunoraHandlers(
        ...userFixtures(),
        lunora(api.sub_agents.functions.listSubAgentApprovals, { cut: [], requests: [REQUEST] }),
        lunora(api.chat.tool_permissions.respondToToolApproval, (args) => {
            answers.push(args);

            return { alreadyResolved: false, streamId: null };
        }),
        lunora(api.chat.ask_user.answerAskUser, (args) => {
            questionAnswers.push(args);

            return { alreadyResolved: false, streamId: null };
        }),
        ...fixtures,
    );

const meta = {
    args: { composerThreadId: "thread-parent", parentThreadId: "thread-parent", runId: RUN_ID },
    component: SubAgentApprovals,
    decorators: [
        // The cards sit in the parent's transcript, whose chat they read. No tray is open for it here, so they stay where they are.
        (Story) => (
            <ChatThreadContext value={{ isNewThread: false, model: "gpt-4o", thread: null, threadId: "thread-parent" }}>
                <Story />
            </ChatThreadContext>
        ),
    ],
    parameters: { layout: "padded", msw: { handlers: { lunora: handlers() } } },
    title: "Chat/Sub-agents/Approval in the parent",
} satisfies Meta<typeof SubAgentApprovals>;

export default meta;

type Story = StoryObj<typeof meta>;

const ALLOWED_FOR_A_PERIOD = /for 1 hour|for today/iu;
const MORE_WAITING = "More requests are waiting in the sub-agent's chat.";

/** The sub-agent waits: its request names it, the tool and the server, and offers allow once, deny and always allow, never an allow for a period. */
export const Waiting: Story = {
    play: async ({ canvas }) => {
        const card = await canvas.findByRole("group", { name: '/tidy wants to run "delete"' });

        await expect(card).toHaveTextContent("Waiting for your approval");
        await expect(within(card).getByText("Files")).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Approve delete once" })).toBeEnabled();
        await expect(canvas.getByRole("button", { name: "Deny delete" })).toBeEnabled();
        await expect(canvas.getByRole("button", { name: "Always allow delete" })).toBeEnabled();
        // The claim refuses a timed allow for a sub-agent's request, so the card does not offer one.
        await expect(canvas.queryByRole("button", { name: ALLOWED_FOR_A_PERIOD })).not.toBeInTheDocument();
        await expect(canvas.queryByText(MORE_WAITING)).not.toBeInTheDocument();
    },
};

/** Approved from the parent: the answer goes to the child's thread, and the card says the tool runs. */
export const Answered: Story = {
    play: async ({ canvas }) => {
        answers.length = 0;
        await userEvent.click(await canvas.findByRole("button", { name: "Approve delete once" }));

        await expect(await canvas.findByText("Approved — running tool")).toBeVisible();
        await expect(canvas.getByRole("button", { name: "Deny delete" })).toBeDisabled();
        await waitFor(async () => {
            await expect(answers.at(-1)).toMatchObject({ approvalId: "approval-1", decision: "approve", threadId: CHILD_ID });
        });
    },
};

/** The claim refused the answer (the sub-agent ended meanwhile): a toast says why, and the card asks again. */
export const Refused: Story = {
    parameters: {
        msw: {
            handlers: { lunora: handlers(lunoraError(api.chat.tool_permissions.respondToToolApproval, "BAD_REQUEST", "This sub-agent has already ended.")) },
        },
    },
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Deny delete" }));

        const toast = await screen.findByText("This sub-agent has already ended.");
        // The toast fades in from `opacity: 0` once it is mounted: judge it when the fade has ended, not on a frame of it.
        const item = await waitFor(() => {
            const mounted = toast.closest('[data-sonner-toast][data-mounted="true"]');

            expect(mounted).not.toBeNull();

            return mounted as Element;
        });

        await transitionsEnded(item);
        await expect(toast).toBeVisible();
        await waitFor(async () => {
            await expect(canvas.getByRole("button", { name: "Deny delete" })).toBeEnabled();
            await expect(canvas.getByRole("group", { name: '/tidy wants to run "delete"' })).toHaveTextContent("Waiting for your approval");
        });
    },
};

/** A long tool input, cut by the server: the card says how much it does not show, in the locale's number format. */
export const LongInput: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: handlers(
                    lunora(api.sub_agents.functions.listSubAgentApprovals, { cut: [], requests: [{ ...REQUEST, omittedCharacters: 1200, skillSlug: null }] }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await canvas.findByRole("group", { name: 'The sub-agent wants to run "delete"' });

        // The arguments are open from the start for the person who answers.
        await expect(canvas.getByText(/1,200 more characters not shown; approving runs the whole call/u)).toBeVisible();
    },
};

/** The list failed to load: an error, not an empty card. */
export const LoadError: Story = {
    parameters: {
        msw: { handlers: { lunora: handlers(lunoraError(api.sub_agents.functions.listSubAgentApprovals, "INTERNAL", "Shard unavailable", 500)) } },
    },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("alert")).toHaveTextContent("Could not load the sub-agent's requests.");
        await expect(canvas.queryByRole("button", { name: "Approve delete once" })).not.toBeInTheDocument();
    },
};

/** The list's cap dropped some of this run's requests: the card says more wait in the child's thread. */
export const CutShort: Story = {
    parameters: {
        msw: { handlers: { lunora: handlers(lunora(api.sub_agents.functions.listSubAgentApprovals, { cut: [RUN_ID], requests: [REQUEST] })) } },
    },
    play: async ({ canvas }) => {
        await canvas.findByRole("group", { name: '/tidy wants to run "delete"' });
        await expect(canvas.getByText(MORE_WAITING)).toBeVisible();
    },
};

/** The list has not answered yet: a polite status, not an empty card. */
export const Loading: Story = {
    parameters: { msw: { handlers: { lunora: handlers(lunoraPending(api.sub_agents.functions.listSubAgentApprovals)) } } },
    play: async ({ canvas }) => {
        await expect(await canvas.findByRole("status")).toHaveTextContent("Loading the sub-agent's requests…");
    },
};

const questionHandlers = (...fixtures: LunoraFixture[]) => {
    return {
        msw: { handlers: { lunora: handlers(lunora(api.sub_agents.functions.listSubAgentApprovals, { cut: [], requests: [QUESTION] }), ...fixtures) } },
    };
};

/** The sub-agent asks a question: the chat's own question card, naming it, with its choices and a free answer, but no file attach and no tool to approve. */
export const Question: Story = {
    parameters: questionHandlers(),
    play: async ({ canvas }) => {
        const card = await canvas.findByRole("group", { name: "Which environment should I clean up?" });

        await expect(card).toHaveTextContent("Waiting for your answer");
        // It names who asks, since the question's own text is the heading.
        await expect(within(card).getByText("/tidy has a question")).toBeVisible();
        await expect(within(card).getByRole("button", { name: "Staging" })).toBeEnabled();
        await expect(within(card).getByRole("button", { name: "Production" })).toBeEnabled();
        await expect(within(card).getByRole("textbox", { name: "Your answer" })).toBeVisible();
        await expect(within(card).getByRole("button", { name: "Dismiss" })).toBeEnabled();
        await expect(within(card).queryByRole("button", { name: "Attach file" })).not.toBeInTheDocument();
        await expect(canvas.queryByRole("button", { name: /approve|deny|always allow/iu })).not.toBeInTheDocument();
    },
};

/** A choice picked in the parent: the answer goes to the CHILD's thread through `answerAskUser`, never as a tool approval. */
export const QuestionAnswered: Story = {
    parameters: questionHandlers(),
    play: async ({ canvas }) => {
        questionAnswers.length = 0;
        answers.length = 0;
        await userEvent.click(await canvas.findByRole("button", { name: "Staging" }));

        await expect(await canvas.findByText("Answer sent — continuing")).toBeVisible();
        await waitFor(async () => {
            await expect(questionAnswers.at(-1)).toMatchObject({ answer: "Staging", approvalId: "approval-question", threadId: CHILD_ID });
        });
        await expect(answers).toHaveLength(0);
    },
};

/** Dismissed: the run carries on without an answer, and the request says `null`. */
export const QuestionDismissed: Story = {
    parameters: questionHandlers(),
    play: async ({ canvas }) => {
        questionAnswers.length = 0;
        await userEvent.click(await canvas.findByRole("button", { name: "Dismiss" }));

        await expect(await canvas.findByText("Dismissed — continuing without an answer")).toBeVisible();
        await waitFor(async () => {
            await expect(questionAnswers.at(-1)).toMatchObject({ answer: null, approvalId: "approval-question", threadId: CHILD_ID });
        });
    },
};

/** Several questions in one card, each with its own choices, sent together as one list of answers. */
export const SeveralQuestions: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: handlers(
                    lunora(api.sub_agents.functions.listSubAgentApprovals, {
                        cut: [],
                        requests: [
                            {
                                ...QUESTION,
                                question: {
                                    questions: [
                                        { choices: ["Staging", "Production"], question: "Which environment?" },
                                        { choices: ["Logs", "Caches"], multiSelect: true, question: "What may I delete?" },
                                    ],
                                },
                            },
                        ],
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        questionAnswers.length = 0;
        await canvas.findByRole("group", { name: "/tidy has a few questions" });
        await userEvent.click(canvas.getByRole("radio", { name: "Staging" }));
        await userEvent.click(canvas.getByRole("checkbox", { name: "Logs" }));
        await userEvent.click(canvas.getByRole("button", { name: "Send answer" }));

        await waitFor(async () => {
            await expect(questionAnswers.at(-1)).toMatchObject({
                answers: [{ selected: ["Staging"] }, { selected: ["Logs"] }],
                approvalId: "approval-question",
                threadId: CHILD_ID,
            });
        });
    },
};

/** A question and a tool request wait in one pause: each card says that answering one lets the sub-agent continue and closes the other. */
export const QuestionBesideAnApproval: Story = {
    parameters: {
        msw: {
            handlers: {
                lunora: handlers(
                    lunora(api.sub_agents.functions.listSubAgentApprovals, {
                        cut: [],
                        requests: [
                            { ...QUESTION, othersOpen: 1 },
                            { ...REQUEST, othersOpen: 1 },
                        ],
                    }),
                ),
            },
        },
    },
    play: async ({ canvas }) => {
        await canvas.findByRole("group", { name: "Which environment should I clean up?" });
        await expect(canvas.getAllByText(/Answering this one lets it continue, and the others close unanswered\./u)).toHaveLength(2);
    },
};

/** A pause with one request carries no such note. */
export const NoNoteForOneRequest: Story = {
    play: async ({ canvas }) => {
        await canvas.findByRole("group", { name: '/tidy wants to run "delete"' });
        await expect(canvas.queryByText(/the others close unanswered/u)).not.toBeInTheDocument();
    },
};

/** The owner paused the bot (or everything): the answer is refused with the pause's own words, and the card asks again. */
export const QuestionRefusedWhilePaused: Story = {
    parameters: questionHandlers(lunoraError(api.chat.ask_user.answerAskUser, "CONFLICT", "This bot is paused. Resume it to start anything new.")),
    play: async ({ canvas }) => {
        await userEvent.click(await canvas.findByRole("button", { name: "Staging" }));

        const toast = await screen.findByText("This bot is paused. Resume it to start anything new.");
        // The toast fades in from `opacity: 0` once it is mounted: judge it when the fade has ended, not on a frame of it.
        const item = await waitFor(() => {
            const mounted = toast.closest('[data-sonner-toast][data-mounted="true"]');

            expect(mounted).not.toBeNull();

            return mounted as Element;
        });

        await transitionsEnded(item);
        await expect(toast).toBeVisible();
        await waitFor(async () => {
            await expect(canvas.getByRole("button", { name: "Staging" })).toBeEnabled();
            await expect(canvas.getByRole("group", { name: "Which environment should I clean up?" })).toHaveTextContent("Waiting for your answer");
        });
    },
};
