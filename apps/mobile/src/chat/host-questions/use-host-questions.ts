import type { AnswerProblemCode } from "@neore/backend/acp/question-answers";
import type { FieldDraft, QuestionDraft } from "@neore/backend/acp/question-draft";
import { answersOfDraft, draftProblems, initialDraft } from "@neore/backend/acp/question-draft";
import { useCallback, useEffect, useRef, useState } from "react";

import { settleQuietly } from "@/offline/quietly";

import type { LiveHostQuestion, QuestionClient } from "./api";
import { answerQuestion, watchHostQuestions } from "./api";
import { hostQuestionText } from "./text";

/**
 * How long a taken answer may leave its question waiting before the card opens again: the computer claims a call within a minute or the
 * call lapses, and one it refuses ends without closing the question. Either way the person must be able to send again.
 */
export const SENT_PATIENCE_MS = 75_000;

export type SendState = "idle" | "sending" | "sent";

/** One question's own state, kept by its request id so two cards never touch each other. */
export interface CardState {
    /** Raised by each submit the form refused: the one trigger for moving focus to the first bad field. */
    attempts: number;
    draft: QuestionDraft;
    failure: string | undefined;
    problems: Record<string, AnswerProblemCode>;
    send: SendState;
}

export interface HostQuestionsState {
    /** The card a question shows: its saved state, or the defaults it starts from. */
    cardOf: (question: LiveHostQuestion) => CardState;
    decline: (question: LiveHostQuestion) => void;
    edit: (question: LiveHostQuestion, fieldId: string, patch: Partial<FieldDraft>) => void;
    /** The questions could not be read, and none was read before. */
    hasFailed: boolean;
    /** The questions the live turn waits on, oldest first. */
    questions: LiveHostQuestion[];
    /** Reads the questions again after a failure. */
    retry: () => void;
    /** How far the server's clock was ahead of this phone's when the questions came: a time of theirs less this is on the phone's clock. */
    skew: number;
    submit: (question: LiveHostQuestion) => void;
}

export const EMPTY_FIELD: FieldDraft = { picks: [], text: "" };

/** What render, an edit and a submit all read a question's card from, so they agree before any state exists. */
const cardOf = (cards: Readonly<Record<string, CardState>>, question: LiveHostQuestion, locale: string | undefined): CardState =>
    cards[question.requestId] ?? { attempts: 0, draft: initialDraft(question.fields, locale), failure: undefined, problems: {}, send: "idle" };

/**
 * The form questions of the chat on screen and everything a person has typed into them. It lives in the list, not in a card, so a draft
 * outlives the live query running again and the app going to the background; a card's state is dropped when its question ends. `threadId`
 * is undefined until the chat can be read, and `enabled` is false unless a computer's turn is live.
 */
export const useHostQuestions = ({
    client,
    enabled,
    locale,
    threadId,
}: {
    client: () => QuestionClient;
    enabled: boolean;
    locale?: string;
    threadId: string | undefined;
}): HostQuestionsState => {
    const [live, setLive] = useState<{ questions: LiveHostQuestion[]; skew: number; threadId: string }>();
    const [hasFailed, setHasFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [cards, setCards] = useState<Record<string, CardState>>({});
    // The requests with an answer out: a second press before the next render sends nothing.
    const [pending] = useState(() => new Set<string>());
    const lapses = useRef(new Map<string, ReturnType<typeof setTimeout>>());
    // What is waiting now, and whether the screen is still there: a send that settles after either must not bring a card back.
    const waitingIds = useRef(new Set<string>());
    const isMounted = useRef(false);

    useEffect(() => {
        if (threadId === undefined || !enabled) {
            setLive(undefined);

            return undefined;
        }

        const stop = watchHostQuestions(client(), threadId, {
            onFailed: () => setHasFailed(true),
            onQuestions: (questions) => {
                setHasFailed(false);
                // One read gives every question the same `now`.
                setLive({ questions, skew: questions[0] === undefined ? 0 : questions[0].now - Date.now(), threadId });
            },
        });

        return () => {
            stop();
            setHasFailed(false);
            setLive(undefined);
        };
        // `client` answers the one client of the app.
    }, [attempt, enabled, threadId]);

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;

            for (const timer of lapses.current.values()) {
                clearTimeout(timer);
            }

            lapses.current.clear();
        };
    }, []);

    // Another chat's answer never shows here.
    const questions = live !== undefined && live.threadId === threadId ? live.questions : [];

    // A question that ended takes its card state, its timer and its send mark with it.
    useEffect(() => {
        const waiting = new Set(questions.map((question) => question.requestId));

        waitingIds.current = waiting;

        setCards((current) => {
            const stale = Object.keys(current).filter((id) => !waiting.has(id));

            if (stale.length === 0) {
                return current;
            }

            return Object.fromEntries(Object.entries(current).filter(([id]) => waiting.has(id)));
        });

        for (const [id, timer] of lapses.current) {
            if (waiting.has(id)) {
                continue;
            }

            clearTimeout(timer);
            lapses.current.delete(id);
        }
    }, [questions]);

    const patch = useCallback((question: LiveHostQuestion, change: (card: CardState) => CardState) => {
        setCards((current) => {
            return { ...current, [question.requestId]: change(cardOf(current, question, locale)) };
        });
    }, [locale]);

    const edit = useCallback(
        (question: LiveHostQuestion, fieldId: string, change: Partial<FieldDraft>) => {
            patch(question, (card) => {
                // An error clears when its field is edited: the next submit judges it again.
                const problems = Object.fromEntries(Object.entries(card.problems).filter(([id]) => id !== fieldId));

                return { ...card, draft: { ...card.draft, [fieldId]: { ...card.draft[fieldId] ?? EMPTY_FIELD, ...change } }, problems };
            });
        },
        [patch],
    );

    const send = useCallback(
        (question: LiveHostQuestion, body: { action: "accept"; answers: ReturnType<typeof answersOfDraft> } | { action: "decline" }) => {
            const { requestId } = question;

            if (threadId === undefined || pending.has(requestId)) {
                return;
            }

            pending.add(requestId);
            patch(question, (card) => {
                return { ...card, failure: undefined, send: "sending" };
            });

            // Each call settles its own card; the shared client keeps no callbacks between calls. `answerQuestion` never rejects.
            const run = async (): Promise<void> => {
                const outcome = await answerQuestion(client(), { body, requestId, text: hostQuestionText(locale), threadId });

                pending.delete(requestId);

                if (!isMounted.current || !waitingIds.current.has(requestId)) {
                    return;
                }

                if (outcome.kind === "failed") {
                    patch(question, (card) => {
                        return { ...card, failure: outcome.failure, send: "idle" };
                    });

                    return;
                }

                patch(question, (card) => {
                    return { ...card, send: "sent" };
                });
                clearTimeout(lapses.current.get(requestId));
                lapses.current.set(
                    requestId,
                    setTimeout(() => {
                        lapses.current.delete(requestId);
                        patch(question, (card) => {
                            return { ...card, failure: hostQuestionText(locale).notTaken, send: "idle" };
                        });
                    }, SENT_PATIENCE_MS),
                );
            };

            settleQuietly(run());
        },
        [client, locale, patch, pending, threadId],
    );

    const submit = useCallback(
        (question: LiveHostQuestion) => {
            const card = cardOf(cards, question, locale);

            if (card.send !== "idle") {
                return;
            }

            const problems = draftProblems(question.fields, card.draft, locale);
            const isRefused = Object.keys(problems).length > 0;

            patch(question, (current) => {
                return { ...current, attempts: isRefused ? current.attempts + 1 : current.attempts, problems };
            });

            if (!isRefused) {
                send(question, { action: "accept", answers: answersOfDraft(question.fields, card.draft, locale) });
            }
        },
        [cards, locale, patch, send],
    );

    const decline = useCallback((question: LiveHostQuestion) => send(question, { action: "decline" }), [send]);

    const cardFor = useCallback((question: LiveHostQuestion) => cardOf(cards, question, locale), [cards, locale]);

    return {
        cardOf: cardFor,
        decline,
        edit,
        hasFailed: hasFailed && live === undefined,
        questions,
        retry: () => setAttempt((current) => current + 1),
        skew: live?.skew ?? 0,
        submit,
    };
};
