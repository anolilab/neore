"use client";

/**
 * The form questions a host thread's live turn waits on, beside its permission cards: a card for each. One that ended, or that the computer
 * did not pass on, is no longer here: the turn's saved reply shows it (`thread/host-questions-record.tsx`).
 */

import { useLingui } from "@lingui/react/macro";
import type { HostAnswer } from "@neore/backend/acp/question-answers";
import { Button } from "@neore/ui/components/button";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { Fragment, useEffect, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { useStatusSkew } from "../browser-live-view/status-clock";
import type { HostQuestionSend } from "./host-question-card";
import HostQuestionCard from "./host-question-card";
import useHostSendErrorMessages from "./host-send-errors";

const useHostQuestionsQuery = (threadId: string, running: boolean, unlockProof: string | undefined) => {
    const crpc = useCRPC();

    // Only while a turn is live: a question waits inside one. The proof opens a locked chat's read, as the stream query's does.
    return useQuery(crpc.acp.questions.getHostQuestions.queryOptions(running ? { threadId: threadId as never, unlockProof } : skipToken));
};

/**
 * How long a taken answer may leave its question waiting before the card opens again. The computer claims a call within a minute or the call
 * lapses (`ACP_CLAIM_WINDOW_MS`), and one it refuses ends without closing the question: either way the person must be able to send again.
 */
const SENT_PATIENCE_MS = 75_000;

/** A waiting card whose answer was taken: it opens again if the question is still here after `SENT_PATIENCE_MS`. Unmounts once the question ends. */
const SentWatch: FC<{ onLapse: () => void }> = ({ onLapse }) => {
    useEffect(() => {
        const timer = setTimeout(onLapse, SENT_PATIENCE_MS);

        return () => clearTimeout(timer);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- one timer per send: a new callback identity must not restart it
    }, []);

    return null;
};

const HostQuestions: FC<{ agent: string; running: boolean; threadId: string; unlockProof: string | undefined }> = ({
    agent,
    running,
    threadId,
    unlockProof,
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const messages = useHostSendErrorMessages();
    const { data: questions, dataUpdatedAt, isError, isFetching, refetch } = useHostQuestionsQuery(threadId, running, unlockProof);
    // The time a question ends is on the server's clock: one read gives every question the same `now`.
    const skew = useStatusSkew(questions?.[0]?.now, dataUpdatedAt);
    const answer = useMutation(crpc.acp.questions.answerHostQuestion.mutationOptions());
    const [sends, setSends] = useState<Record<string, { failure?: string; send: HostQuestionSend }>>({});

    // The agent may be waiting on an answer the person cannot see: said, never shown as "nothing asked".
    if (questions === undefined && isError) {
        return (
            <div className="surface-flat flex flex-wrap items-center gap-2 rounded-xl p-3 text-sm" role="alert">
                <p className="text-destructive">{t`Could not load the agent's questions.`}</p>
                <Button disabled={isFetching} onClick={() => refetch()} size="sm" type="button" variant="ghost">
                    {t`Try again`}
                </Button>
            </div>
        );
    }

    if (questions === undefined || questions.length === 0) {
        return null;
    }

    const settle = (requestId: string, next: { failure?: string; send: HostQuestionSend }): void => {
        setSends((current) => {
            return { ...current, [requestId]: next };
        });
    };

    const refusalText = (reason: "busy" | "not_waiting" | "offline" | "outdated" | "secret" | "too_long" | undefined): string => {
        switch (reason) {
            case "not_waiting": {
                return t`This question was already answered.`;
            }
            case "secret": {
                return t`That looks like a password or a key. Set it on your computer instead of typing it here.`;
            }
            case "too_long": {
                return t`These answers are too long to send together. Shorten them.`;
            }
            default: {
                return messages[reason ?? "busy"];
            }
        }
    };

    const submit = (requestId: string, body: { action: "accept"; answers: HostAnswer[] } | { action: "decline" }): void => {
        settle(requestId, { send: "sending" });
        // `mutateAsync`, not `mutate` with callbacks: several cards share this mutation, and a second `mutate` drops the first one's callbacks, which
        // would leave that card locked on "sending". Each call settles its own card.
        answer
            .mutateAsync({ ...body, requestId, threadId: threadId as never, unlockProof })
            .then((result) => settle(requestId, result.sent ? { send: "sent" } : { failure: refusalText(result.reason), send: "idle" }))
            // The server's own words are English and for a developer: the form was already checked by the same rules before it was sent.
            .catch(() => settle(requestId, { failure: t`Could not send your answer.`, send: "idle" }));
    };

    return (
        <ul aria-label={t`Questions from the agent`} className="flex flex-col gap-2">
            {questions.map((question) => {
                const own = sends[question.requestId];

                return (
                    <Fragment key={question.requestId}>
                        {own?.send === "sent" && (
                            <SentWatch
                                onLapse={() => settle(question.requestId, { failure: t`Your computer did not take the answer. Send it again.`, send: "idle" })}
                            />
                        )}
                        <HostQuestionCard
                            agent={agent}
                            failure={own?.failure}
                            onAnswer={(answers) => submit(question.requestId, { action: "accept", answers })}
                            onDecline={() => submit(question.requestId, { action: "decline" })}
                            question={question}
                            send={own?.send ?? "idle"}
                            until={question.expiresAt - skew}
                        />
                    </Fragment>
                );
            })}
        </ul>
    );
};

export default HostQuestions;
