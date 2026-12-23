/**
 * The guards every send of a chat passes, whoever sends it: the composer, and a media run started from a gallery tile's preview dialog.
 * One place, so the two cannot drift: an empty prompt, one past `MAX_PROMPT_CHARS`, one that looks like a secret, a send already
 * being made, and where a draft that passed goes (a reply or an earlier run is streaming: it queues; offline: it stays put).
 *
 * Pure. What each caller does with the answer (a notice under the input, an inline message in the dialog) is its own.
 */
import { MAX_PROMPT_CHARS } from "@neore/ai/constants";

/** Why a draft is not sent now, and nothing else happens to it. */
export type DraftRefusal = "busy" | "empty" | "secret" | "tooLong";

export interface DraftState {
    /** The composer's attachments: a draft with no text but a file is still one. */
    hasAttachments?: boolean;
    /** Another send of the page is being made (the composer's submit flag, a run the dialog is starting), or the composer is locked (a permission mode being saved). */
    isBusy: boolean;
    /** Asked last, only for a draft that passed every other check: a caller whose check has a side effect (the composer's notice) is not called for a draft already refused. */
    looksLikeSecret: () => boolean;
    text: string;
}

/**
 * Why the draft is refused, in the order the composer has always checked them (empty, too long, secret, busy), or `undefined` when it may go on.
 * `empty` is a text of only whitespace with no attachment; `tooLong` is past the server's limit.
 */
export const draftRefusal = ({ hasAttachments = false, isBusy, looksLikeSecret, text }: DraftState): DraftRefusal | undefined => {
    if (!text.trim() && !hasAttachments) {
        return "empty";
    }

    if (text.length > MAX_PROMPT_CHARS) {
        return "tooLong";
    }

    if (looksLikeSecret()) {
        return "secret";
    }

    return isBusy ? "busy" : undefined;
};

/** Where a draft that passed `draftRefusal` goes. */
export type SendRoute = "offline" | "queue" | "send" | "wait";

export interface RouteState {
    /** The chat has a queue to join (a thread's composer, not a comparison or a new chat). */
    canQueue: boolean;
    isOffline: boolean;

    /**
     * A reply streams, an earlier media run is generating (its placeholder row is pending, which survives a reload), or another send of the chat
     * has begun and its reply does not stream yet.
     */
    isStreaming: boolean;
}

/**
 * `queue`: a reply or run is streaming and the chat has a queue, which sends the draft when it ends (offline too: the queue waits for the
 * network). `wait`: the same with no queue, nothing happens. `offline`: not streaming (or no queue) and the network is gone; the draft
 * stays where it is. `send`: goes now.
 */
export const sendRoute = ({ canQueue, isOffline, isStreaming }: RouteState): SendRoute => {
    if (isStreaming && canQueue) {
        return "queue";
    }

    if (isOffline) {
        return "offline";
    }

    return isStreaming ? "wait" : "send";
};
