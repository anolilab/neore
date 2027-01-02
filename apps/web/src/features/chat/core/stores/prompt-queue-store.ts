"use client";

/**
 * Prompt queue store — per-thread queues of messages submitted while a turn was
 * streaming.
 *
 * Mirrored per thread into sessionStorage so a reload does not lose them. A
 * queued attachment is kept by its uploaded file id, never its bytes, and comes
 * back as an uploaded attachment with an empty stand-in `File`, which the
 * composer neither previews nor edits; one without an id is counted as lost
 * instead. The queue lives in the tab's
 * sessionStorage, not shared by every tab on the thread: each tab drains its own
 * queue, so a shared one would send its head once per open tab. A duplicated tab
 * starts with a copy, which is restored paused like any other. Closing the tab
 * does not lose the queue either: the next tab on that thread takes it over, once
 * (`closed-tab-queues.ts`). A restored queue is
 * always paused — it waits for "Send next" rather than auto-sending prompts the
 * user may no longer remember queuing. Only a message queued in THIS visit is
 * sent while its chat is off screen (`this-visit-queue.ts`); a restored or taken
 * over one never is, so none of this file's restore paths marks anything. Storage can be unavailable (private
 * windows, blocked site data), so every access is guarded and failure just
 * means the queue is in-memory only.
 *
 * The transition rules live in `core/utils/prompt-queue.ts`.
 */

import { create } from "zustand";

import type { PromptQueueState, QueuedOverrides, QueuedPrompt, StoredAttachment } from "@/features/chat/core/utils/prompt-queue";
import {
    dequeuePrompt,
    editQueuedPrompt,
    EMPTY_PROMPT_QUEUE,
    enqueuePrompt,
    moveQueuedPrompt,
    prependPrompt,
    removeQueuedPrompt,
    restorePromptQueue,
    serializePromptQueue,
    settleQueuedSteer,
    stepQueuedPrompt,
} from "@/features/chat/core/utils/prompt-queue";

import type { PendingAttachment } from "./chat-ui-store";
import { endClosedTabQueues, keepForNextTab, noteCopy, startClosedTabQueues, takeClosedTabQueues, wasTakenOver } from "./closed-tab-queues";
import {
    claimPromptQueueRestore,
    isPromptQueueRestoreAllowed,
    PROMPT_QUEUE_STORAGE_KEY_PREFIX as STORAGE_KEY_PREFIX,
    registerPromptQueueStore,
} from "./prompt-queue-session";
import { useQueueEditStore } from "./queue-edit-store";
import { carryThisVisit, forgetThisVisit, markThisVisit } from "./this-visit-queue";

export { allowPromptQueueRestore, clearPromptQueues } from "./prompt-queue-session";

export type QueuedChatPrompt = QueuedPrompt<PendingAttachment>;
type ThreadQueue = PromptQueueState<PendingAttachment>;

interface PromptQueueStore {
    /** Replaces a queued message's text (and, when given, its model and search mode) in place; a steered message is left as it is. */
    edit: (threadId: string, id: string, text: string, overrides?: QueuedOverrides) => void;

    /**
     * Queues a message. A caller that retries a send it already made passes that send's id, so the backend knows it is the same message.
     * `thisVisit`: the person queued it just now, behind a running reply (`this-visit-queue.ts`), so it may go out while its chat is not on
     * screen. Only a composer's own queueing says so; a restore, a take-over, a held send and a media run never do.
     */
    enqueue: (threadId: string, prompt: Omit<QueuedChatPrompt, "id"> & { id?: string }, options?: { thisVisit?: boolean }) => void;
    /** Puts the prompt first and lifts a pause, so it is the next one sent. */
    enqueueNext: (threadId: string, prompt: Omit<QueuedChatPrompt, "id"> & { id?: string }) => void;

    /**
     * Keeps a send asked for while the browser was offline, so it goes once the network is back, even if the thread's
     * composer unmounted meanwhile. `explicit` (the Send next button) sticks. Memory only: a reload restores the queue paused.
     */
    holdOffline: (threadId: string, explicit: boolean) => void;

    /** Loads a thread's queue from sessionStorage once per page load, if memory has none. */
    hydrate: (threadId: string) => void;
    /** Moves a queued message to `toIndex`, or one place up (`-1`) or down (`1`). */
    move: (threadId: string, id: string, to: number | { step: -1 | 1 }) => void;
    /** Sends asked for offline, by thread. */
    offlineHolds: Record<string, { explicit: boolean }>;
    queues: Record<string, ThreadQueue>;
    remove: (threadId: string, id: string) => void;
    /** Marks messages as held by the server (`QueuedPrompt.heldAt`), or as no longer held. */
    setHeld: (threadId: string, ids: ReadonlyArray<string>, held: boolean) => void;
    /** `byError`: the pause is a reply's error (the only pause an explicit held send may lift); any other pause clears that mark. */
    setPaused: (threadId: string, paused: boolean, byError?: boolean) => void;
    /** `steerRun` answered: keeps the steer (`accepted`) or makes it an ordinary queued message (`refused`). */
    settleSteer: (threadId: string, steerId: string, outcome: "accepted" | "refused") => void;
    /** Marks whether a send was made under a queued message's id whose answer may have been lost. */
    setTried: (threadId: string, id: string, tried: boolean) => void;
    /** Removes and returns the oldest queued prompt. */
    shift: (threadId: string) => QueuedChatPrompt | undefined;
    /** Removes and returns the thread's offline-held send, if any. */
    takeOfflineHold: (threadId: string) => { explicit: boolean } | undefined;
    /** While the thread is shown: takes over what closed tabs left queued for it. Returns what ends that. */
    takeOverClosedTabs: (threadId: string) => () => void;
}

const generatePromptId = () => `queued-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;

/** Keeps an attachment by its uploaded file id; one still uploading or failed has none, so it is not kept. */
export const toStoredAttachment = (attachment: PendingAttachment): StoredAttachment | undefined =>
    attachment.status === "complete" && attachment.fileId
        ? {
              fileId: attachment.fileId,
              kind: attachment.type,
              mediaType: attachment.file.type,
              name: attachment.name,
              size: attachment.restoredSize ?? attachment.file.size,
              ...(attachment.pageNote && { pageNote: attachment.pageNote }),
              ...(attachment.voiceNote && { voiceNote: attachment.voiceNote }),
          }
        : undefined;

/** An uploaded attachment again: the send reads only its file id, so its `File` is an empty stand-in. */
export const fromStoredAttachment = (stored: StoredAttachment, index: number): PendingAttachment => {
    return {
        file: new File([], stored.name, { type: stored.mediaType }),
        fileId: stored.fileId,
        // By position as well: the same uploaded file can be attached twice, and each chip is removed on its own.
        id: `restored-${index}-${stored.fileId}`,
        name: stored.name,
        restoredSize: stored.size,
        status: "complete",
        type: stored.kind,
        ...(stored.pageNote && { pageNote: stored.pageNote }),
        ...(stored.voiceNote && { voiceNote: stored.voiceNote }),
    };
};

const readStoredQueue = (threadId: string): string | null => {
    try {
        return globalThis.sessionStorage?.getItem(STORAGE_KEY_PREFIX + threadId) ?? null;
    } catch {
        return null;
    }
};

const removeStoredQueue = (threadId: string): void => {
    try {
        globalThis.sessionStorage?.removeItem(STORAGE_KEY_PREFIX + threadId);
    } catch {
        // Storage is blocked altogether: there is nothing stored to come back.
    }
};

/** The messages this page load read back from storage, by thread: another tab may turn out to have taken them (`keepFor`). */
const restoredIds = new Map<string, ReadonlySet<string>>();

const writeStoredQueue = (threadId: string, queue: ThreadQueue): void => {
    try {
        const serialized = serializePromptQueue(queue, toStoredAttachment);

        keepForNextTab(threadId, serialized);

        if (serialized) {
            globalThis.sessionStorage?.setItem(STORAGE_KEY_PREFIX + threadId, serialized);
        } else {
            globalThis.sessionStorage?.removeItem(STORAGE_KEY_PREFIX + threadId);
        }
    } catch {
        // Quota or blocked storage: the queue still works for this page load. An older stored copy must not come back on a
        // reload with messages already sent in it, so it goes (a removal needs no quota).
        removeStoredQueue(threadId);
    }
};

export const usePromptQueueStore = create<PromptQueueStore>()((set, get) => {
    // `clearPromptQueues` lives apart from the store (`prompt-queue-session`) and drops what is in memory through this.
    registerPromptQueueStore({
        keepFor: (userId) => {
            startClosedTabQueues(userId, () => {
                const waiting = Object.entries(get().queues);

                for (const [threadId, queue] of waiting) {
                    // Read back from this tab's storage a moment before another tab took the queue over: the messages are that tab's.
                    const taken = wasTakenOver(threadId) ? restoredIds.get(threadId) : undefined;

                    if (taken !== undefined) {
                        const items = queue.items.filter((item) => !taken.has(item.id));

                        set((state) => {
                            return { queues: { ...state.queues, [threadId]: { ...queue, items } } };
                        });
                        writeStoredQueue(threadId, { ...queue, items });
                        continue;
                    }

                    keepForNextTab(threadId, serializePromptQueue(queue, toStoredAttachment));
                }
            });
        },
        reset: () => {
            endClosedTabQueues();
            restoredIds.clear();
            forgetThisVisit();
            // The ended session's held sends go too: a later queue under the same thread id must not inherit its request.
            set({ offlineHolds: {}, queues: {} });
            // An editor left open by the ended session goes with its queue, or the next message in that thread could not be edited.
            useQueueEditStore.getState().clear();
        },
    });

    const update = (threadId: string, next: (queue: ThreadQueue) => ThreadQueue) => {
        // A write that beats the composer's hydrate effect must not clobber the stored queue.
        get().hydrate(threadId);

        const current = get().queues[threadId] ?? EMPTY_PROMPT_QUEUE;
        const updated = next(current);

        if (updated === current) {
            return;
        }

        set((state) => {
            return { queues: { ...state.queues, [threadId]: updated } };
        });

        // Before the session is confirmed, in memory only: storing it would replace the queue kept from before a reload,
        // which `hydrate` merges in once it may be read.
        if (isPromptQueueRestoreAllowed()) {
            writeStoredQueue(threadId, updated);
        }
    };

    /** Messages of a tab that was closed, behind this tab's own. All of them wait then: the person queued these in another moment. */
    const takeOver = (threadId: string, serialized: string) => {
        const taken = restorePromptQueue(serialized, fromStoredAttachment);

        if (taken === undefined) {
            return;
        }

        update(threadId, (queue) => {
            const known = new Set(queue.items.map((item) => item.id));
            const items = taken.items.filter((item) => !known.has(item.id));

            return items.length === 0 ? queue : { ...queue, items: [...queue.items, ...items], paused: true };
        });
    };

    return {
        edit: (threadId, id, text, overrides) => {
            const renamed = generatePromptId();

            // Before the write: whoever watches the queue reads the head's mark when the write is announced. A changed message has a
            // new id and is still the person's message of this visit; one that did not change keeps its id, and the spare mark is unused.
            carryThisVisit(id, renamed);
            update(threadId, (queue) => editQueuedPrompt(queue, id, text, renamed, overrides));
        },
        enqueue: (threadId, prompt, options) => {
            const id = prompt.id ?? generatePromptId();

            // Before the write, for the same reason as in `edit`.
            if (options?.thisVisit === true) {
                markThisVisit(threadId, id);
            }

            update(threadId, (queue) => enqueuePrompt(queue, { ...prompt, id }));
        },
        enqueueNext: (threadId, prompt) =>
            update(threadId, (queue) => {
                return { ...prependPrompt(queue, { ...prompt, id: prompt.id ?? generatePromptId() }), paused: false };
            }),
        hydrate: (threadId) => {
            // Not yet: not marked either, so the first read once the session is confirmed still restores it.
            if (!claimPromptQueueRestore(threadId)) {
                return;
            }

            const current = get().queues[threadId];
            const isTaken = wasTakenOver(threadId);
            const restored = isTaken ? undefined : restorePromptQueue(readStoredQueue(threadId), fromStoredAttachment);

            if (isTaken) {
                removeStoredQueue(threadId);
                noteCopy(threadId, undefined);
            }

            if (!current?.items.length) {
                if (restored) {
                    restoredIds.set(threadId, new Set(restored.items.map((item) => item.id)));
                    set((state) => {
                        return { queues: { ...state.queues, [threadId]: restored } };
                    });
                    writeStoredQueue(threadId, restored);
                }

                return;
            }

            // Queued before the session was confirmed, so kept in memory only (`update`): the stored queue comes first, in
            // its paused state, then what was queued since; then both are stored.
            const storedIds = new Set(restored?.items.map((item) => item.id));

            restoredIds.set(threadId, storedIds);

            const merged: ThreadQueue = restored
                ? { ...restored, items: [...restored.items, ...current.items.filter((item) => !storedIds.has(item.id))] }
                : current;

            set((state) => {
                return { queues: { ...state.queues, [threadId]: merged } };
            });
            writeStoredQueue(threadId, merged);
        },
        holdOffline: (threadId, explicit) =>
            set((state: PromptQueueStore) => {
                return { offlineHolds: { ...state.offlineHolds, [threadId]: { explicit: explicit || state.offlineHolds[threadId]?.explicit === true } } };
            }),
        move: (threadId, id, to) =>
            update(threadId, (queue) => (typeof to === "number" ? moveQueuedPrompt(queue, id, to) : stepQueuedPrompt(queue, id, to.step))),
        offlineHolds: {},
        queues: {},
        remove: (threadId, id) => update(threadId, (queue) => removeQueuedPrompt(queue, id)),
        setHeld: (threadId, ids, held) =>
            update(threadId, (queue) => {
                if (queue.items.every((item) => !ids.includes(item.id) || (!held && item.heldAt === undefined))) {
                    return queue;
                }

                const heldAt = held ? Date.now() : undefined;

                return { ...queue, items: queue.items.map((item) => (ids.includes(item.id) ? { ...item, heldAt } : item)) };
            }),
        setPaused: (threadId, paused, byError = false) => {
            update(threadId, (queue) => (queue.paused === paused ? queue : { ...queue, paused }));
            useQueueEditStore.getState().markErrorPause(threadId, paused && byError);
        },
        setTried: (threadId, id, tried) =>
            update(threadId, (queue) => {
                const target = queue.items.find((item) => item.id === id);

                if (!target || Boolean(target.tried) === tried) {
                    return queue;
                }

                return { ...queue, items: queue.items.map((item) => (item === target ? { ...item, tried } : item)) };
            }),
        settleSteer: (threadId, steerId, outcome) => update(threadId, (queue) => settleQueuedSteer(queue, steerId, outcome)),
        shift: (threadId) => {
            const { next, state } = dequeuePrompt(get().queues[threadId] ?? EMPTY_PROMPT_QUEUE);

            if (next) {
                update(threadId, () => state);
            }

            return next;
        },
        takeOverClosedTabs: (threadId) => takeClosedTabQueues(threadId, (serialized) => takeOver(threadId, serialized)),
        takeOfflineHold: (threadId) => {
            const held = get().offlineHolds[threadId];

            if (held) {
                set((state: PromptQueueStore) => {
                    const offlineHolds = { ...state.offlineHolds };

                    delete offlineHolds[threadId];

                    return { offlineHolds };
                });
            }

            return held;
        },
    };
});

/** Selector for one thread's queue; returns a stable empty queue when there is none. */
export const selectThreadQueue =
    (threadId: string | undefined) =>
    (state: PromptQueueStore): ThreadQueue =>
        (threadId ? state.queues[threadId] : undefined) ?? EMPTY_PROMPT_QUEUE;
