/**
 * "Ask for changes" on a plan: the plan is declined, then the agent gets the person's words (`use-plan-changes.ts`). What is written is kept
 * here, by thread and request: the card leaves as soon as the decline is taken, and the words must not leave with it. In memory only.
 */
import { create } from "zustand";

import { cleanPromptText } from "@/features/chat/core/utils/prompt-queue";

import { onSessionSwitchClear } from "../split/composer-drafts";
import type { PendingRequest } from "./host-permission-card";

/** The open field, as the card draws it. */
export interface PlanChangesField {
    /** Why the last Send did not get through. */
    error?: string;
    /** Send waits while other words are on their way into the turn. */
    isBlocked: boolean;
    /** The plan is declined already: what is left is to give the agent the words. */
    isDeclined: boolean;
    /** The request is no longer listed: nothing is left to decline. */
    isGone: boolean;
    isSending: boolean;
    text: string;
}

export interface PlanChangesEntry extends Pick<PlanChangesField, "error" | "isDeclined" | "isSending" | "text"> {
    /** The request as it was when the field opened, to draw its card once the list no longer has it. */
    request: PendingRequest;
}

type Entries = Readonly<Record<string, PlanChangesEntry>>;

const NONE: Entries = {};

const usePlanChangesStore = create<{ threads: Readonly<Record<string, Entries>> }>(() => {
    return { threads: {} };
});

// eslint-disable-next-line unicorn/no-top-level-side-effects -- registers the store's emptying at an account switch, once, when the module loads
onSessionSwitchClear((phase) => {
    if (phase === "after") {
        usePlanChangesStore.setState({ threads: {} });
    }
});

export const planChangesOfThread = (threadId: string): Entries => usePlanChangesStore.getState().threads[threadId] ?? NONE;

const write = (threadId: string, entries: Entries): void => {
    usePlanChangesStore.setState((state) => {
        return { threads: { ...state.threads, [threadId]: entries } };
    });
};

/** Opens the field for a request; one that is open keeps what it holds. */
export const openPlanChanges = (threadId: string, request: PendingRequest): void => {
    const entries = planChangesOfThread(threadId);

    if (entries[request.requestId] === undefined) {
        write(threadId, { ...entries, [request.requestId]: { isDeclined: false, isSending: false, request, text: "" } });
    }
};

export const updatePlanChanges = (threadId: string, requestId: string, change: Partial<PlanChangesEntry>): void => {
    const entries = planChangesOfThread(threadId);
    const entry = entries[requestId];

    if (entry !== undefined) {
        write(threadId, { ...entries, [requestId]: { ...entry, ...change } });
    }
};

export const closePlanChanges = (threadId: string, requestId: string): void => {
    const others = Object.entries(planChangesOfThread(threadId)).filter(([id]) => id !== requestId);

    write(threadId, Object.fromEntries(others));
};

/** The words still held in cards, which keep the request ids of an "Add to this turn" as the words in the message box do. */
export const planChangesWords = (entries: Entries): string[] => Object.values(entries).map((entry) => cleanPromptText(entry.text));

export const usePlanChanges = (threadId: string): Entries => usePlanChangesStore((state) => state.threads[threadId] ?? NONE);
