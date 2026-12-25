"use client";

/**
 * The questions a coding agent asked during a turn, read-only under its reply: what it asked and how each ended, with the answers in the
 * ask-user card's own list. Plain text only; nothing here can be answered again.
 */

import { useLingui } from "@lingui/react/macro";
import { writtenNote } from "@neore/backend/acp/question-answers";
import type { SavedHostQuestion } from "@neore/backend/agent/ui-messages";
import type { FC } from "react";

import type { AskUserAnswerEntry } from "./ask-user-questions";
import { AskUserAnswerList } from "./ask-user-questions";

const HostQuestionsRecord: FC<{ questions: ReadonlyArray<SavedHostQuestion> }> = ({ questions }) => {
    const { i18n, t } = useLingui();
    /** A yes or no and a number are kept as values, never as text in one language: they are worded here. No grouping: a number may be a port or a year. */
    const wordsOf = (value: boolean | number): string => {
        if (typeof value === "number") {
            return i18n.number(value, { maximumSignificantDigits: 21, useGrouping: false });
        }

        return value ? t`Yes` : t`No`;
    };
    const outcomes = {
        answered: t`Answered`,
        cancelled: t`Not answered`,
        declined: t`Declined`,
        expired: t`Expired`,
        refused: t`Not collected`,
        unrecorded: t`No answer recorded`,
    };

    return (
        <ul aria-label={t`Questions the agent asked`} className="my-2 flex flex-col gap-2">
            {questions.map((question) => {
                const entries: AskUserAnswerEntry[] = (question.answers ?? []).map((answer) => {
                    const note = writtenNote(answer, i18n.locale);

                    return {
                        question: answer.question,
                        selected: answer.value === undefined ? answer.selected : [wordsOf(answer.value)],
                        ...(note !== undefined && { note }),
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
