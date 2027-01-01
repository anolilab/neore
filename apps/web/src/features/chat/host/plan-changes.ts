/**
 * "Ask for changes" on a plan: the plan is declined, then the agent gets the person's words. What is written is kept here, beside the
 * card, by thread and request: the card leaves as soon as the decline is taken, and the words must not leave with it. Memory only.
 */
import { useSyncExternalStore } from "react";

import { onSessionSwitchClear } from "../split/composer-drafts";
import type { PendingRequest } from "./host-permission-card";

export interface PlanChangesEntry {
    /** Why the last Send did not get through. */
    error?: string;
    /** The plan is declined already: what is left is to give the agent the words. */
    isDeclined: boolean;
    isSending: boolean;
    /** The request as it was when the field opened, to draw its card once the list no longer has it. */
    request: PendingRequest;
    text: string;
}

type Entries = Readonly<Record<string, PlanChangesEntry>>;

const NONE: Entries = {};

const threads = new Map<string, Entries>();
const listeners = new Set<() => void>();

const notify = (): void => {
    for (const listener of listeners) {
        listener();
    }
};

const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);

    return () => listeners.delete(listener);
};

const entriesOf = (threadId: string): Entries => threads.get(threadId) ?? NONE;

const write = (threadId: string, entries: Entries): void => {
    threads.set(threadId, entries);
    notify();
};

export const planChangesOf = (threadId: string, requestId: string): PlanChangesEntry | undefined => entriesOf(threadId)[requestId];

/** Opens the field for a request; one that is open keeps what it holds. */
export const openPlanChanges = (threadId: string, request: PendingRequest): void => {
    if (planChangesOf(threadId, request.requestId) === undefined) {
        write(threadId, { ...entriesOf(threadId), [request.requestId]: { isDeclined: false, isSending: false, request, text: "" } });
    }
};

export const updatePlanChanges = (threadId: string, requestId: string, change: Partial<PlanChangesEntry>): void => {
    const entry = planChangesOf(threadId, requestId);

    if (entry !== undefined) {
        write(threadId, { ...entriesOf(threadId), [requestId]: { ...entry, ...change } });
    }
};

export const closePlanChanges = (threadId: string, requestId: string): void => {
    const others = Object.entries(entriesOf(threadId)).filter(([id]) => id !== requestId);

    write(threadId, Object.fromEntries(others));
};

// eslint-disable-next-line unicorn/no-top-level-side-effects -- registers the store's emptying at an account switch, once, when the module loads
onSessionSwitchClear((phase) => {
    if (phase !== "after") {
        return;
    }

    threads.clear();
    notify();
});

export const usePlanChanges = (threadId: string): Entries =>
    useSyncExternalStore(
        subscribe,
        () => entriesOf(threadId),
        () => entriesOf(threadId),
    );
