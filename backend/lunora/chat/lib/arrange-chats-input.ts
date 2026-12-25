/**
 * The input of the `arrangeChats` tool, shared by the tool, the write that carries it out (`chat/sidebar-agent.ts`) and the approval
 * card, which shows the same moves the write makes (`@neore/backend/chat/arrange-chats-input`). Pure.
 */
import type { ArchiveSkipCode, CollectionColor, CollectionRefusalCode } from "../collections/logic";
import { COLLECTION_COLORS, normalizeCollectionName, validateCollectionName } from "../collections/logic";
import { parseFollowUpInstant } from "./follow-up-time";

export const ARRANGE_CHATS_TOOL_NAME = "arrangeChats";
export const LIST_CHATS_TOOL_NAME = "listChats";

export const CHAT_MOVES = ["archive", "file", "pin", "restore", "snooze", "unfile", "unpin", "wake"] as const;

export interface ChatMove {
    chatIds: string[];
    /** `file`: one of the person's collections, by id. */
    collectionId?: string;
    move: (typeof CHAT_MOVES)[number];
    /** `file`: a collection to make for these chats, instead of `collectionId`. */
    newCollection?: { color?: CollectionColor; name: string };
    /** `snooze`: when the chats come back, an ISO time with its offset. Without it they stay away until the person wakes them. */
    until?: string;
    /** `snooze`: they come back when a pull request linked to them changes, instead of `until`. */
    untilPullRequestChange?: boolean;
}

/** Why a chat was left as it was. */
export type MoveRefusal = ArchiveSkipCode | CollectionRefusalCode | "newer_choice" | "no_open_pull_request" | "not_archived";

export const MAX_MOVES = 10;
/** Chats one move may name: as many as a collection holds. */
export const MAX_CHATS_PER_MOVE = 25;
export const MAX_LISTED_CHATS = 100;

const moveProblem = ({ chatIds, collectionId, move, newCollection, until, untilPullRequestChange }: ChatMove): string | undefined => {
    if (chatIds.length === 0 || chatIds.length > MAX_CHATS_PER_MOVE) {
        return `A move names 1 to ${String(MAX_CHATS_PER_MOVE)} chats.`;
    }

    if (move === "file" ? (collectionId === undefined) === (newCollection === undefined) : collectionId !== undefined || newCollection !== undefined) {
        return "Only the move `file` takes a collection: either collectionId or newCollection.";
    }

    if (newCollection !== undefined) {
        return (
            validateCollectionName(normalizeCollectionName(newCollection.name)) ??
            (newCollection.color === undefined || COLLECTION_COLORS.includes(newCollection.color) ? undefined : "That is not a collection colour.")
        );
    }

    if (untilPullRequestChange === true && (move !== "snooze" || until !== undefined)) {
        return "Only the move `snooze` takes `untilPullRequestChange`, and not together with `until`.";
    }

    if (until === undefined) {
        return undefined;
    }

    return move === "snooze" && parseFollowUpInstant(until) !== undefined
        ? undefined
        : "Only the move `snooze` takes `until`: an ISO 8601 time with its offset.";
};

/** Why the moves cannot be made as they are written, or `undefined`. */
export const arrangeProblem = (moves: ReadonlyArray<ChatMove>): string | undefined => {
    if (moves.length === 0 || moves.length > MAX_MOVES) {
        return `Give 1 to ${String(MAX_MOVES)} moves.`;
    }

    for (const move of moves) {
        const problem = moveProblem(move);

        if (problem !== undefined) {
            return problem;
        }
    }

    return undefined;
};
