/**
 * What the coding agent changed after a person sent it a review (`composeDiffComments`), read from the messages of the thread. Pure.
 *
 * It tells only what the replies recorded: the writes the agent's own tool calls named. So a file no reply lists has "no change
 * recorded", and nothing here says whether a comment was dealt with.
 */
import { stripHiddenText } from "@neore/ai/utils";
import { getVisibleUserText } from "@neore/chat-ui/utils/page-context";

import { REVIEW_MESSAGE_START } from "@/features/chat/host/diff-comments";
import type { SentComment } from "@/features/chat/host/parse-diff-comments";
import { parseDiffComments } from "@/features/chat/host/parse-diff-comments";
import type { UIMessage } from "@/lib/agent";

import { classifyPatch } from "./host-changes-lines";

type HostChangesData = NonNullable<UIMessage["hostChanges"]>;

/**
 * What the replies after a review say about a commented file. `gone`: the last of them that wrote it left no file there, by a deletion or
 * a move (a move is recorded as one file gone and another made, with nothing that ties the two). `waiting`: a reply can still report it.
 */
export type FileSinceReview = "changed" | "gone" | "unrecorded" | "waiting";

/** Whether a turn is at work in the thread. `unsettled`: none is known, but one may have begun or ended a moment ago. */
export type TurnState = "idle" | "running" | "unsettled";

/** A file in one reply's changes. */
export interface ChangePlace {
    messageId: string;
    path: string;
}

export interface TurnSinceReview {
    /** The first line of the reply, or else of the prompt it answers, to tell the replies apart. Not trusted: plain text only. */
    excerpt?: string;
    /** The files the review commented on come first. */
    files: (HostChangesData["files"][number] & { commented: boolean })[];
    /** The reply whose patch it is: a comment on the patch belongs to it. */
    messageId: string;
    /** The reply's place among all replies after the review, from 1: a reply that recorded no change is counted, not listed. */
    number: number;
    /** Absent when the reply kept no diff. */
    patch?: string;
}

export interface ChangesSinceReview {
    /** `change` is where the latest reply that wrote the comment's file recorded it; `path` is written as that reply has it. */
    comments: (SentComment & { change?: ChangePlace; since: FileSinceReview })[];
    /** The files the review commented on, each counted once, and those of them a later reply changed, deleted or moved. */
    files: { changed: number; commented: number };
    /** A turn can still add to this. */
    isOpen: boolean;
    turns: TurnSinceReview[];
}

type ThreadMessage = Pick<UIMessage, "hostChanges" | "id" | "parts" | "role" | "status" | "text">;

type Review = ReturnType<typeof parseDiffComments>;

/** Kept for each message, which stays the same object until it changes: this runs again with every part of a reply that streams. */
const parsed = new WeakMap<ThreadMessage, { review: Review }>();

const reviewOf = (message: ThreadMessage): Review => {
    if (message.role !== "user" || !message.text.startsWith(REVIEW_MESSAGE_START)) {
        return undefined;
    }

    const known = parsed.get(message) ?? { review: parseDiffComments(message.text) };

    parsed.set(message, known);

    return known.review;
};

/** A message is stored without hidden characters, so a path that has some is compared without them. */
const asSent = (path: string): string => stripHiddenText(path).text;

/** The first line with something to read in it, without the characters a person cannot see. */
const firstLineOf = (text: string): string | undefined => {
    for (const [line] of text.matchAll(/\S.*/gu)) {
        const plain = stripHiddenText(line).text.trim();

        if (plain !== "") {
            return plain;
        }
    }

    return undefined;
};

/**
 * What a reply was about. The review itself is not among `before`: every review begins alike. A turn the agent began itself opens with a
 * system row and answers no prompt.
 */
const excerptOf = (reply: ThreadMessage, before: ReadonlyArray<ThreadMessage>): string | undefined => {
    const opener = before.findLast((message) => message.role !== "assistant");

    return firstLineOf(reply.text) ?? (opener?.role === "user" ? firstLineOf(getVisibleUserText(opener)) : undefined);
};

/** Whether a patch deletes the file. The header is looked for only between hunks: a hunk can hold lines of the same text. */
const deletes = (patch: HostChangesData["patch"], path: string): boolean => {
    if (typeof patch !== "string" || !patch.includes(`--- a/${path}\n+++ /dev/null`)) {
        return false;
    }

    const headers = classifyPatch(patch).filter((line) => line.kind === "header");

    return headers.some((line, index) => line.text === `--- a/${path}` && headers[index + 1]?.text === "+++ /dev/null");
};

/**
 * The comments of a review and the replies after it, up to the next review (whose own replies follow it) or the end of the thread.
 * `undefined` when the message is not a review.
 */
export const changesSinceReview = (messages: ReadonlyArray<ThreadMessage>, reviewId: string, turnState: TurnState): ChangesSinceReview | undefined => {
    const start = messages.findIndex((message) => message.id === reviewId);
    const review = messages[start] && reviewOf(messages[start]);

    if (review === undefined) {
        return undefined;
    }

    const after = messages.slice(start + 1);
    const next = after.findIndex((message) => reviewOf(message) !== undefined);
    const range = next === -1 ? after : after.slice(0, next);
    const commented = new Set(review.comments.map((comment) => comment.path));
    const last = new Map<string, { change: ChangePlace; since: FileSinceReview }>();
    let number = 0;

    const turns = range.flatMap((message, index): TurnSinceReview[] => {
        if (message.role !== "assistant") {
            return [];
        }

        number += 1;

        const { hostChanges, id } = message;

        if (!hostChanges) {
            return [];
        }

        const excerpt = excerptOf(message, range.slice(0, index));

        const files = hostChanges.files.map((file) => {
            return { ...file, commented: commented.has(asSent(file.path)) };
        });

        for (const file of files) {
            if (file.commented) {
                last.set(asSent(file.path), {
                    change: { messageId: id, path: file.path },
                    since: file.added === 0 && deletes(hostChanges.patch, file.path) ? "gone" : "changed",
                });
            }
        }

        return [
            {
                files: [...files.filter((file) => file.commented), ...files.filter((file) => !file.commented)],
                messageId: id,
                number,
                ...(excerpt !== undefined && { excerpt }),
                ...(typeof hostChanges.patch === "string" && { patch: hostChanges.patch }),
            },
        ];
    });

    // Once another review was sent, no reply can be added to this one. Until then, a turn that runs or is about to may still report a file.
    // A turn that ended with nothing to say saves no reply, so what it began with can stay the last message: a prompt, this review, or the
    // system row of a turn the agent began itself.
    const latest = range.at(-1) ?? messages[start];
    const isSaved = latest?.status === "success" || latest?.status === "failed";
    const hasEnded = isSaved && (latest.role === "assistant" ? turnState !== "running" : turnState === "idle");
    const isOpen = next === -1 && !hasEnded;

    return {
        comments: review.comments.map((comment) => {
            return { ...comment, ...(last.get(comment.path) ?? { since: isOpen ? "waiting" : "unrecorded" }) };
        }),
        files: { changed: last.size, commented: commented.size },
        isOpen,
        turns,
    };
};
