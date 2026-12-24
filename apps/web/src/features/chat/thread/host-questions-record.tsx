"use client";

/**
 * The questions a coding agent asked during a turn, read-only under its reply: what it asked and how each ended, with the answers in the
 * ask-user card's own list. Plain text only; nothing here can be answered again.
 */

import { useLingui } from "@lingui/react/macro";
import type { SavedHostQuestion } from "@neore/backend/agent/ui-messages";
import type { FC } from "react";

import type { AskUserAnswerEntry } from "./ask-user-questions";
import { AskUserAnswerList } from "./ask-user-questions";

const HostQuestionsRecord: FC<{ questions: ReadonlyArray<SavedHostQuestion> }> = ({ questions }) => {
    const { t } = useLingui();
    const outcomes = {
        answered: t`Answered`,
        cancelled: t`Not answered`,
        declined: t`Declined`,
        expired: t`Expired`,
        refused: t`Not collected`,
    };

    return (
        <ul aria-label={t`Questions the agent asked`} className="my-2 flex flex-col gap-2">
            {questions.map((question) => {
                const entries: AskUserAnswerEntry[] = (question.answers ?? []).map((answer) => {
                    return {
                        question: answer.question,
                        // A yes or no is kept as a value, never as English: it is worded here.
                        selected: answer.value === undefined ? answer.selected : [answer.value ? t`Yes` : t`No`],
                        ...(answer.note !== undefined && { note: answer.note }),
                    };
                });

                return (
                    <li className="surface-flat rounded-xl p-3 text-sm" key={question.requestId}>
                        <p className="text-muted-foreground text-xs">{outcomes[question.state]}</p>
                        <p className="whitespace-pre-wrap">{question.message}</p>
                        {entries.length > 0 && <AskUserAnswerList entries={entries} />}
                    </li>
                );
            })}
        </ul>
    );
};

export default HostQuestionsRecord;
