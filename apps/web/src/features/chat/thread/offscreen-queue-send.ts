/**
 * One look at a chat whose reply has ended, by the tab-wide sender (`offscreen-queue-sender.tsx`): what it reads, decides and does with
 * the head of the chat's queue. Apart from React, so the race rules (one send at a time per chat, everything asked again after an
 * `await`, a message put back when its send does not start) are tested on their own (`offscreen-queue-send.test.ts`).
 */

import type { QueuedChatPrompt } from "@/features/chat/core/stores/prompt-queue-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import type { QueuedOverrides } from "@/features/chat/core/utils/prompt-queue";

import type { OffscreenDecision, OffscreenThread } from "./offscreen-queue";

/** How long to wait before asking a chat again whose row still says its reply runs, and how many times. */
export const STILL_RUNNING_RETRY_MS = 1500;
export const STILL_RUNNING_RETRIES = 3;

/** How long to wait before the first new read of a chat that could not be read, doubling to the longest wait. */
export const READ_RETRY_MS = 2000;
export const READ_RETRY_MAX_MS = 60_000;

export interface OffscreenSendDependencies<TThread extends OffscreenThread> {
    /** The decision for the chat now, from the live stores: asked before the chat's row is read and again after it. */
    decide: (threadId: string, thread: TThread | null | undefined) => OffscreenDecision;
    /** The message left the queue and is being sent: what the watch of its reply was waiting for starts over. */
    onSending: (threadId: string) => void;
    /** The chat's row, read once (not a subscription). */
    readThread: (threadId: string) => Promise<TThread | null>;
    /** Asked again after `delayMs`: the chat's row still says its reply runs, or it could not be read. */
    retryLater: (threadId: string, delayMs: number) => void;
    /** The composer's own send, made without the composer. */
    send: (threadId: string, thread: TThread, head: QueuedChatPrompt, overrides: QueuedOverrides) => Promise<{ refused: boolean; started: boolean }>;
    /** The session the sender acts for: when it has changed by the time a send answers, nothing of that send is put back. */
    session: () => unknown;
}

export const createOffscreenSender = <TThread extends OffscreenThread>(dependencies: OffscreenSendDependencies<TThread>) => {
    // One look per chat at a time, from the first read until its message has left the queue: a second call while one is out is dropped,
    // since its trigger (the reply's end) is the same event.
    const inFlight = new Set<string>();
    const retries = new Map<string, number>();
    const readFailures = new Map<string, number>();
    const emptyReads = new Map<string, number>();

    return {
        /** A chat that is no longer watched: its retries start over. */
        forget: (threadId: string): void => {
            retries.delete(threadId);
            readFailures.delete(threadId);
            emptyReads.delete(threadId);
        },

        /** Resolves with what held the send, when something did: the sender keeps the lasting holds apart. */
        attempt: async (threadId: string): Promise<OffscreenDecision | undefined> => {
            if (inFlight.has(threadId)) {
                return undefined;
            }

            inFlight.add(threadId);

            try {
                // Cheap holds first: nothing is read from the server for a chat that cannot send.
                const first = dependencies.decide(threadId, undefined);

                if (first.kind === "wait" && first.reason !== "thread-unknown") {
                    return first;
                }

                const session = dependencies.session();
                let thread: TThread | null;

                try {
                    thread = await dependencies.readThread(threadId);
                } catch {
                    // The read failed (the network, a socket that was closing): asked again, ever less often. Never a lasting hold: the
                    // chat is not known to be unreadable, and a short outage must not leave the message until the person is back.
                    const failures = (readFailures.get(threadId) ?? 0) + 1;

                    readFailures.set(threadId, failures);
                    dependencies.retryLater(threadId, Math.min(READ_RETRY_MAX_MS, READ_RETRY_MS * 2 ** (failures - 1)));

                    return { kind: "wait", reason: "thread-unknown" };
                }

                readFailures.delete(threadId);

                // The account changed while the chat was read: nothing of the old session's queue is this one's to send.
                if (dependencies.session() !== session) {
                    return undefined;
                }

                // No chat answered: also what `getThread` says for a moment while the sign-in token is renewed. Only a second empty answer
                // in a row means the chat is gone, which is a lasting hold; the first is asked again shortly.
                if (thread === null) {
                    const empty = (emptyReads.get(threadId) ?? 0) + 1;

                    emptyReads.set(threadId, empty);

                    if (empty === 1) {
                        dependencies.retryLater(threadId, READ_RETRY_MS);

                        return { kind: "wait", reason: "thread-unknown" };
                    }
                } else {
                    emptyReads.delete(threadId);
                }

                // The row says the reply still runs (it ends a moment after its stream does): asked again shortly, a few times, then left.
                if (thread?.status === "running") {
                    const tries = (retries.get(threadId) ?? 0) + 1;

                    retries.set(threadId, tries);

                    if (tries <= STILL_RUNNING_RETRIES) {
                        dependencies.retryLater(threadId, STILL_RUNNING_RETRY_MS);
                    }

                    return undefined;
                }

                retries.delete(threadId);

                // Everything is asked again after the await: the person may have opened the chat, stopped it or edited the message.
                const decision = dependencies.decide(threadId, thread);

                if (decision.kind === "pause") {
                    usePromptQueueStore.getState().setPaused(threadId, true, true);

                    return undefined;
                }

                const head = usePromptQueueStore.getState().queues[threadId]?.items[0];

                if (decision.kind === "wait" || head === undefined || thread === null) {
                    return decision.kind === "wait" ? decision : undefined;
                }

                // Out of the queue before anything else can look at it: from here the message is this send's.
                usePromptQueueStore.getState().remove(threadId, head.id);
                dependencies.onSending(threadId);

                const outcome = await dependencies.send(threadId, thread, head, decision.overrides);

                // A session that ended while the send was out takes its queues with it: the message is not put back into the next one's.
                if (!outcome.started && dependencies.session() === session) {
                    // Not sent (refused, the network, a limit): back at the head under its own id, and the queue waits for the person.
                    const { enqueueNext, setPaused } = usePromptQueueStore.getState();

                    enqueueNext(threadId, {
                        attachments: head.attachments,
                        ...(head.draftFrom !== undefined && { draftFrom: head.draftFrom }),
                        id: head.id,
                        ...(head.model !== undefined && { model: head.model }),
                        ...(head.searchMode !== undefined && { searchMode: head.searchMode }),
                        text: head.text,
                    });
                    // An error pauses as one (a held send may lift it); a refusal (banned words, a paused chat) is the person's to fix.
                    setPaused(threadId, true, !outcome.refused);
                }

                return undefined;
            } finally {
                inFlight.delete(threadId);
            }
        },
    };
};
