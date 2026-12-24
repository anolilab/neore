import { stripHiddenText } from "@neore/ai/utils";

/** The reply a `/fork` continues from: the last one that finished, as the message list shows it. */
export interface ForkTarget {
    id: string;
    /** Its place in the loaded message list, kept in the new chat's record the way a fork from the reply's own button keeps it. */
    index: number;
}

/**
 * The text as it is sent: hidden characters go, as they do when a message is sent or queued (`cleanPromptText`). A draft that reads
 * `/fork` only after they go is `/fork`: it must not pass for a message that is cleaned into the command later.
 */
const sentText = (text: string): string => stripHiddenText(text).text;

/** Whether a draft is `/fork` and nothing else. */
export const isForkCommand = (text: string): boolean => sentText(text).trim().toLowerCase() === "/fork";

const FORK_WORD = /^\/fork(?:\s|$)/iu;

/** Whether a draft starts with the `/fork` command, with or without text after it. */
export const isForkAttempt = (text: string): boolean => FORK_WORD.test(sentText(text).trimStart());

/** Whether a draft is `/fork` followed by text: the command takes none, so it runs nothing and the text stays. */
export const isForkWithText = (text: string): boolean => isForkAttempt(text) && !isForkCommand(text);

/** The part of a message `lastCompletedReply` reads. */
interface ForkMessage {
    id: string;
    role: string;
    status?: string;
}

/**
 * The last reply that finished: a fork continues from there, never from a reply still being written or one that failed. Null when
 * the chat has none.
 */
export const lastCompletedReply = (messages: ReadonlyArray<ForkMessage>): ForkTarget | null => {
    const index = messages.findLastIndex((message) => message.role === "assistant" && message.status === "success");
    const found = messages[index];

    return found === undefined ? null : { id: found.id, index };
};

/** Why a `/fork` is not run before the server is asked, in the order they are checked. */
export type ForkGateRefusal = "busy" | "has_files" | "has_text" | "no_reply" | "no_thread" | "not_owner";

/**
 * What stops a `/fork` before it is sent. `isOwner` is false only when the access read answered that the person is not the chat's
 * owner: while it is still loading the server decides (`branchThread` refuses a non-owner), so an unknown owner is not a refusal here.
 */
export const forkGateRefusal = (state: {
    /** Files or references are attached to the draft: they stay with it, and the command takes none. */
    hasFiles: boolean;
    isOwner: boolean | undefined;
    isStreaming: boolean;
    target: ForkTarget | null;
    text: string;
    threadId: string | undefined;
}): ForkGateRefusal | undefined => {
    if (!state.threadId) {
        return "no_thread";
    }

    if (isForkWithText(state.text)) {
        return "has_text";
    }

    if (state.hasFiles) {
        return "has_files";
    }

    if (state.isStreaming) {
        return "busy";
    }

    if (state.target === null) {
        return "no_reply";
    }

    return state.isOwner === false ? "not_owner" : undefined;
};

/** Why the server refused a fork (`chat/functions.ts#branchThread`): by the error's code, `failed` for anything else. */
export type ForkRefusal = "failed" | "locked" | "moving" | "not_owner" | "rate_limited" | "unavailable";

export const forkRefusalOf = (error: unknown): ForkRefusal => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };

    switch (data?.code ?? code) {
        case "BAD_REQUEST":
        case "CONFLICT":
        case "NOT_FOUND": {
            return "unavailable";
        }
        case "FORBIDDEN":
        case "UNAUTHORIZED": {
            return "not_owner";
        }
        case "THREAD_LOCKED": {
            return "locked";
        }
        case "MOVING": {
            return "moving";
        }
        case "TOO_MANY_REQUESTS": {
            return "rate_limited";
        }
        default: {
            return "failed";
        }
    }
};

/**
 * Whether a `/fork` that just finished takes itself from the composer: only the composer it was run from, still shown, on the same
 * chat, with the draft still the bare command. Another chat's draft, even the same word, is not this fork's to clear.
 */
export const clearsDraftAfterFork = (state: {
    currentThreadId: string | undefined;
    draft: string;
    mounted: boolean;
    startedThreadId: string | undefined;
}): boolean => state.mounted && state.currentThreadId === state.startedThreadId && isForkCommand(state.draft);
