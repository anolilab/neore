/**
 * A coding agent's form questions on the phone: the ones the live turn waits on (`getHostQuestions`, owner only) and the person's answer
 * (`answerHostQuestion`). The phone passes no unlock proof (it has no unlock flow), so a locked chat answers nothing here.
 */
import type { LunoraClient, ReturnOf, Unsubscribe } from "@lunora/client";
import type { HostAnswer } from "@neore/backend/acp/question-answers";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import { isThreadRefusal } from "@/offline/message-read";

import type { HostQuestionText } from "./text";

export type QuestionClient = Pick<LunoraClient, "mutation" | "subscribe">;

export type LiveHostQuestion = ReturnOf<typeof api.acp.questions.getHostQuestions>[number];

/**
 * Live: the questions the turn waits on, oldest first. An empty list when the chat is refused; a reload gap (no value) leaves the last answer. Any
 * other failure of the read goes to `onFailed`.
 */
export const watchHostQuestions = (
    client: QuestionClient,
    threadId: string,
    { onFailed, onQuestions }: { onFailed: () => void; onQuestions: (questions: LiveHostQuestion[]) => void },
): Unsubscribe =>
    client.subscribe(
        api.acp.questions.getHostQuestions,
        { threadId: threadId as Id<"threads"> },
        (questions: LiveHostQuestion[] | undefined) => {
            if (questions !== undefined) {
                onQuestions(questions);
            }
        },
        {
            onError: (error: unknown) => {
                if (isThreadRefusal(error)) {
                    onQuestions([]);
                } else {
                    onFailed();
                }
            },
        },
    );

export type AnswerOutcome = { failure: string; kind: "failed" } | { kind: "sent" };

/** The words of each refusal `answerHostQuestion` gives with `sent: false`; a missing reason is a busy computer. */
const refusalWords = (text: HostQuestionText, reason: string | undefined): string => {
    switch (reason) {
        case "not_waiting": {
            return text.alreadyAnswered;
        }
        case "offline": {
            return text.offline;
        }
        case "outdated": {
            return text.outdated;
        }
        case "secret": {
            return text.secret;
        }
        case "too_long": {
            return text.tooLongAll;
        }
        default: {
            return text.busy;
        }
    }
};

/**
 * Sends one answer, once. Never rejects: every failure comes back as words, and the server's own message (English, for a developer, and
 * the form was already judged by the same rules) is never shown. A refusal of the chat is a failure like any other here: the live query
 * ends the card.
 */
export const answerQuestion = async (
    client: QuestionClient,
    { body, requestId, text, threadId }: { body: { action: "accept"; answers: HostAnswer[] } | { action: "decline" }; requestId: string; text: HostQuestionText; threadId: string },
): Promise<AnswerOutcome> => {
    try {
        // `onlineOnly`: an answer held for later could land on a question that has since been asked again.
        const result = await client.mutation(api.acp.questions.answerHostQuestion, { ...body, requestId, threadId: threadId as Id<"threads"> }, { onlineOnly: true });

        return result.sent ? { kind: "sent" } : { failure: refusalWords(text, result.reason), kind: "failed" };
    } catch {
        return { failure: text.failed, kind: "failed" };
    }
};
