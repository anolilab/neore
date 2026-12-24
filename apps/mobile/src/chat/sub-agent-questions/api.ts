import type { LunoraClient, Unsubscribe } from "@lunora/client";
import { isRateLimitedError } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

import type { AnswerFields, RawQuestion } from "./questions";

/** The slice of the client this uses, so tests can fake it. */
export type SubAgentQuestionsClient = Pick<LunoraClient, "mutation" | "query" | "subscribe">;

/** One question a waiting sub-agent asks its owner, from `listSubAgentApprovals`. */
export interface SubAgentQuestion {
    approvalId: string;
    childThreadId: string;
    /** The run's OTHER open requests: an answer resumes the run, which closes them unanswered. */
    othersOpen: number;
    question: RawQuestion;
    runId: string;
    skillSlug: string | null;
}

export interface SubAgentQuestionList {
    /** Runs whose requests the list's cap cut short: more wait in the child's own chat. */
    cut: string[];
    questions: SubAgentQuestion[];
}

/**
 * Live: the questions of the sub-agents waiting in `parentThreadId` (the parent's owner only; a locked parent or a stranger's is
 * refused, which arrives as an error). Only the child's own questions are kept: a tool approval is not answered from here.
 */
export const watchSubAgentQuestions = (
    client: SubAgentQuestionsClient,
    parentThreadId: string,
    onList: (list: SubAgentQuestionList[]) => void,
    onError: (message: string) => void,
): Unsubscribe =>
    client.subscribe(
        api.sub_agents.functions.listSubAgentApprovals,
        { parentThreadId: parentThreadId as Id<"threads"> },
        (result) => {
            onList([
                {
                    cut: [...result.cut],
                    questions: result.requests.flatMap((request) => {
                        if (request.question === null) {
                            return [];
                        }

                        return [
                            {
                                approvalId: request.approvalId,
                                childThreadId: request.childThreadId,
                                othersOpen: request.othersOpen,
                                question: request.question,
                                runId: request.runId,
                                skillSlug: request.skillSlug,
                            },
                        ];
                    }),
                },
            ]);
        },
        { onError: (error) => onError(error.message) },
    );

/** The parent of a sub-agent's chat, or `undefined` for any other chat. A failed read throws: the caller shows no question rather than guess. */
export const readSubAgentParent = async (client: SubAgentQuestionsClient, threadId: string): Promise<string | undefined> => {
    const relationship = await client.query(api.agent.threads.getThreadRelationship, { threadId: threadId as Id<"threads"> });

    return relationship?.branchType === "subagent" ? relationship.parentThreadId : undefined;
};

/**
 * Answers a sub-agent's question on the CHILD's thread (`answerAskUser`; the claim there resumes the run), with no files.
 * `onlineOnly`: a write made while the connection is down is refused, never queued for a later replay. `alreadyResolved` is the
 * server saying another screen answered first, which is the same end.
 */
export const answerSubAgentQuestion = async (
    client: SubAgentQuestionsClient,
    { approvalId, childThreadId, fields }: { approvalId: string; childThreadId: string; fields: AnswerFields },
): Promise<{ alreadyResolved: boolean }> => {
    const result = await client.mutation(api.chat.ask_user.answerAskUser, { ...fields, approvalId, threadId: childThreadId as Id<"threads"> }, { onlineOnly: true });

    return { alreadyResolved: result.alreadyResolved };
};

/** The words for a failed answer: the server's message is not shown (it can name the run's state), only a rate limit is told apart. */
export const isAnswerRateLimited = (error: unknown): boolean => isRateLimitedError(error);
