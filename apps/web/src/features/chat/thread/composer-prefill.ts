"use client";

/**
 * Puts a prompt into one thread's composer for the person to read and send. Never sends: the composer only takes the
 * text (after what is already typed) and gets focus. Requests wait per thread, in order, for the composer of THEIR
 * thread: one made while that thread is not open is taken when it opens, a second one does not replace the first, the
 * same one twice is queued once, and another thread's composer leaves them alone. The shared thread composer (a comparison
 * parent's too) takes them only once its stored draft is back (`useBoundDraftStore`), and not while an untouched prefilled
 * message of THAT thread is sending: its saved draft comes back when the send ends, and text that arrived first would keep it
 * out. Nor while any send of that thread is starting (`send-in-flight.ts`): a failed one hands its text back to an empty
 * composer only, so a prompt that went in first would cost the person their message. Another thread's send holds nothing.
 * Held prompts then go in after the restored draft or the returned text, in order.
 */

import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";

import type { ThreadLoad } from "@/features/chat/core/context/thread-load";
import { isSendStarting, subscribeSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { useBoundDraftStore } from "@/features/chat/split/composer-drafts";

interface Prefill {
    /** Names the prompt: the composer then shows it as a chip with this name instead of the prompt's text. */
    label?: string;
    text: string;
}

interface PrefillState {
    /** Thread ids with a composer that takes prompts mounted; a control that fills one shows only for these. */
    composers: ReadonlySet<string>;
    /** Prompts not yet taken, per thread, oldest first. */
    pending: Readonly<Record<string, ReadonlyArray<Prefill>>>;
}

const usePrefillStore = create<PrefillState>()(() => {
    return { composers: new Set<string>(), pending: {} };
});

/** With `label`, the composer shows the prompt as a chip of that name, and sends its text in the chip's place. */
export const prefillComposer = (threadId: string, text: string, label?: string): void => {
    usePrefillStore.setState((state) => {
        const queued = state.pending[threadId] ?? [];

        // A second click before the composer took the first adds nothing new.
        return queued.some((prefill) => prefill.text === text)
            ? state
            : { pending: { ...state.pending, [threadId]: [...queued, { ...(label !== undefined && { label }), text }] } };
    });
};

/**
 * The thread whose prompts a composer takes: none for the compact bar or a new chat, nor while its thread's read has failed.
 * Its stored draft cannot be bound then (`useStoredDrafts` waits for the thread), so a prompt it took could not go in; with
 * the composer unregistered, Catch up hides, and a prompt queued before goes in once the read recovers.
 */
export const prefillThreadOf = (threadId: string | undefined, compact: boolean, threadLoad: ThreadLoad | undefined): string | undefined =>
    !compact && threadId && threadLoad !== "failed" ? threadId : undefined;

/** Whether `threadId` has a composer on the page that takes prompts. */
export const useComposerTakesPrefill = (threadId: string | undefined): boolean =>
    usePrefillStore((state: PrefillState) => threadId !== undefined && state.composers.has(threadId));

/** Removes and returns every prompt waiting for `threadId`. */
const takeFor = (threadId: string): ReadonlyArray<Prefill> => {
    const waiting = usePrefillStore.getState().pending[threadId];

    if (waiting === undefined) {
        return [];
    }

    usePrefillStore.setState((state) => {
        return { pending: Object.fromEntries(Object.entries(state.pending).filter(([key]) => key !== threadId)) };
    });

    return waiting;
};

const setComposer = (threadId: string, mounted: boolean): void => {
    usePrefillStore.setState((state) => {
        const next = new Set(state.composers);

        if (mounted) {
            next.add(threadId);
        } else {
            next.delete(threadId);
        }

        return { composers: next };
    });
};

/**
 * Whether the draft of `threadId` is not ready to take something written for it: a send of the chat is starting, or, with `awaitStoredDraft`, its
 * stored draft is not back yet.
 */
export const isDraftHeld = (threadId: string, awaitStoredDraft: boolean): boolean => {
    if (isSendStarting(threadId)) {
        return true;
    }

    const bound = useBoundDraftStore.getState();

    return awaitStoredDraft && (!bound.owners.has(threadId) || bound.restoreAfterSendFor === threadId);
};

/**
 * The composer of `threadId` takes each prompt meant for it, in order; `undefined` (a new chat) takes none. With
 * `awaitStoredDraft` (the shared composer, whose draft comes back from storage), it takes them only once that draft is,
 * and after the draft a prefilled message's send brings back. Any composer holds them while a send of its thread is starting.
 */
export const useComposerPrefill = (
    threadId: string | undefined,
    onPrefill: (text: string, label?: string) => void,
    { awaitStoredDraft = false } = {},
): void => {
    const handle = useEffectEvent(onPrefill);

    useEffect(() => {
        if (threadId === undefined) {
            return undefined;
        }

        setComposer(threadId, true);

        const drain = (): void => {
            if (usePrefillStore.getState().pending[threadId] === undefined) {
                return;
            }

            // A failed send gives its text back only to an empty composer: the prompt goes in after it, once the send has ended.
            if (isDraftHeld(threadId, awaitStoredDraft)) {
                return;
            }

            for (const { label, text } of takeFor(threadId)) {
                handle(text, ...(label === undefined ? [] : [label]));
            }
        };

        drain();

        const stopPending = usePrefillStore.subscribe(drain);
        const stopBound = awaitStoredDraft ? useBoundDraftStore.subscribe(drain) : undefined;
        const stopSend = subscribeSendStarting((ended) => {
            if (ended.threadId === threadId) {
                drain();
            }
        });

        return () => {
            stopPending();
            stopBound?.();
            stopSend();
            setComposer(threadId, false);
        };
    }, [awaitStoredDraft, threadId]);
};

/** For tests: forgets every queued prompt and mounted composer. */
export const resetComposerPrefillForTests = (): void => {
    usePrefillStore.setState({ composers: new Set<string>(), pending: {} });
};
