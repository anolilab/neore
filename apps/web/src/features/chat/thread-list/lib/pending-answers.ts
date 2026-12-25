import { msg } from "@lingui/core/macro";
import { createElement } from "react";
import { createStore, useStore } from "zustand";

import { onSessionSwitchClear } from "@/features/chat/split/composer-drafts";
import { LocalizedMessage } from "@/lib/localized-message";
import { showError } from "@/lib/toast";

/** How long an answer given from the sidebar waits, with an Undo, before it is sent. */
export const ANSWER_UNDO_MS = 5000;

export type RowDecision = "approve" | "deny";

export interface PendingAnswer {
    approvalId: string;
    decision: RowDecision;
    /** Set once the wait is over and the answer is on its way: it can no longer be taken back. */
    sending: boolean;
    threadId: string;
    /** Who gave it: an answer of one account is never sent as another's. */
    userId: string;
}

interface PendingAnswers {
    answers: Readonly<Record<string, PendingAnswer>>;
}

/**
 * What sends an answer once its wait is over; it tells the person itself when the send fails. `isCurrent` turns false when the answer
 * was dropped meanwhile (a sign-out or an account switch): ask it after every wait, right before sending.
 */
export type AnswerSender = (answer: PendingAnswer, isCurrent: () => boolean) => Promise<void>;

const store = createStore<PendingAnswers>(() => {
    return { answers: {} };
});

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** The sender is set by the mounted `usePendingAnswerSender`; `listening` says the session-switch listener is registered. */
const registry: { listening: boolean; sender: AnswerSender | undefined } = { listening: false, sender: undefined };

const without = (approvalId: string): Record<string, PendingAnswer> =>
    Object.fromEntries(Object.entries(store.getState().answers).filter(([id]) => id !== approvalId));

const forget = (approvalId: string): void => {
    clearTimeout(timers.get(approvalId));
    timers.delete(approvalId);
    store.setState({ answers: without(approvalId) });
};

/**
 * Sends an answer whose wait is over. The send is the sender's: it checks the request is still open and the account the same, and
 * tells the person when it fails. The answer leaves the store when that is done, either way, so the row returns to waiting.
 */
const settle = async (approvalId: string): Promise<void> => {
    const answer = store.getState().answers[approvalId];

    timers.delete(approvalId);

    if (answer === undefined) {
        return;
    }

    const { sender } = registry;

    if (sender === undefined) {
        // Nothing mounted to send it: a send that failed. The request stays open and the person is told.
        forget(approvalId);
        showError(createElement(LocalizedMessage, { message: msg`Could not send your answer. Please try again.` }));

        return;
    }

    const sent: PendingAnswer = { ...answer, sending: true };
    // This very send, not another of the same request: the store may have been cleared and the request answered again meanwhile.
    const isCurrent = (): boolean => store.getState().answers[approvalId] === sent;

    store.setState({ answers: { ...store.getState().answers, [approvalId]: sent } });

    try {
        await sender(sent, isCurrent);
    } catch {
        // The sender tells the person (`usePendingAnswerSender`); what is left to do here is to let the row wait again.
    } finally {
        if (isCurrent()) {
            store.setState({ answers: without(approvalId) });
        }
    }
};

/** Drops every waiting answer, sent or not yet: a sign-out or an account switch. */
export const clearAnswers = (): void => {
    for (const timer of timers.values()) {
        clearTimeout(timer);
    }

    timers.clear();
    store.setState({ answers: {} });
};

/**
 * Starts the wait for an answer. One waiting answer a request: a second tap on the same request is ignored. The timer lives here, in
 * the tab's memory, not in the row or the popover, so moving around the app neither cancels nor repeats it; closing or reloading the
 * tab ends it with nothing sent.
 */
export const scheduleAnswer = (answer: Omit<PendingAnswer, "sending">): boolean => {
    if (store.getState().answers[answer.approvalId] !== undefined) {
        return false;
    }

    if (!registry.listening) {
        // A sign-out, or another account in this tab, drops what the person before it was about to answer. Registered with the first
        // answer: until then there is nothing to drop.
        registry.listening = true;
        onSessionSwitchClear(() => {
            clearAnswers();
        });
    }

    store.setState({ answers: { ...store.getState().answers, [answer.approvalId]: { ...answer, sending: false } } });
    timers.set(
        answer.approvalId,
        setTimeout(() => {
            void settle(answer.approvalId);
        }, ANSWER_UNDO_MS),
    );

    return true;
};

/** Takes an answer back during its wait; once it is on its way it cannot be. */
export const undoAnswer = (approvalId: string): void => {
    if (store.getState().answers[approvalId]?.sending === false) {
        forget(approvalId);
    }
};

export const setAnswerSender = (next: AnswerSender | undefined): void => {
    registry.sender = next;
};

/** The first waiting answer of a chat, oldest first. */
const firstOf = (answers: Readonly<Record<string, PendingAnswer>>, threadId: string): PendingAnswer | undefined =>
    Object.values(answers).find((answer) => answer.threadId === threadId);

export const usePendingAnswerOf = (threadId: string): PendingAnswer | undefined => useStore(store, (state) => firstOf(state.answers, threadId));

/** For tests: the answers as they stand. */
export const pendingAnswersNow = (): Readonly<Record<string, PendingAnswer>> => store.getState().answers;
