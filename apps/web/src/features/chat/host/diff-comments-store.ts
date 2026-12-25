"use client";

/**
 * The comments a person has drafted on host turns' diffs, per thread. In memory: they survive closing the diff view
 * and moving between chats, not a reload, and the server never sees them until they are sent as one message.
 */

import { create } from "zustand";

import type { DiffComment } from "./diff-comments";

/** The most comments one thread's draft holds; the message could not carry more anyway. */
export const MAX_DRAFT_COMMENTS = 30;

const NONE: ReadonlyArray<DiffComment> = [];

/** An earlier review message opened as the draft again. */
interface EditedReview {
    /** The comments that came from it: they leave the draft when another review is opened in its place. */
    commentIds: ReadonlyArray<string>;
    messageId: string;
}

const without = <T>(byThread: Record<string, T>, threadId: string): Record<string, T> =>
    Object.fromEntries(Object.entries(byThread).filter(([id]) => id !== threadId));

interface DiffCommentStore {
    /** Stores the comment and says so; false when the thread's draft is full and nothing was stored. */
    add: (threadId: string, comment: Omit<DiffComment, "id">) => boolean;
    /** Drops the named comments (those that were sent), or the whole draft when none are named. */
    clear: (threadId: string, ids?: ReadonlyArray<string>) => void;
    drafts: Record<string, ReadonlyArray<DiffComment>>;
    /** The earlier review message a thread's draft takes the place of when it is sent, if it was opened from one. */
    editing: Record<string, EditedReview>;
    /** Threads whose draft was just opened from a review: the composer's copy takes the focus once, and says so (`focused`). */
    focusDue: Record<string, true>;
    focused: (threadId: string) => void;
    remove: (threadId: string, id: string) => void;

    /**
     * Opens a sent review message as the draft again, before the comments drafted since and in place of another review opened before.
     * False, and nothing changes, when the draft cannot hold them all.
     */
    reopen: (threadId: string, messageId: string, comments: ReadonlyArray<Omit<DiffComment, "id">>) => boolean;
    /** The draft is a new message again; its comments stay. */
    stopEditing: (threadId: string) => void;
}

export const useDiffCommentStore = create<DiffCommentStore>((set, get) => {
    return {
        add: (threadId, comment) => {
            const current = get().drafts[threadId] ?? NONE;

            if (current.length >= MAX_DRAFT_COMMENTS) {
                return false;
            }

            set((state) => {
                return { drafts: { ...state.drafts, [threadId]: [...(state.drafts[threadId] ?? NONE), { ...comment, id: crypto.randomUUID() }] } };
            });

            return true;
        },
        clear: (threadId, ids) => {
            set((state) => {
                const { [threadId]: current = NONE, ...rest } = state.drafts;
                const kept = ids === undefined ? NONE : current.filter((comment) => !ids.includes(comment.id));

                // Sent or discarded: what is left, or was added since, takes no message's place.
                return { drafts: kept.length === 0 ? rest : { ...rest, [threadId]: kept }, editing: without(state.editing, threadId) };
            });
        },
        drafts: {},
        editing: {},
        focusDue: {},
        focused: (threadId) => {
            set((state) => {
                return { focusDue: without(state.focusDue, threadId) };
            });
        },
        reopen: (threadId, messageId, comments) => {
            // Opened already: a second call (React runs an effect twice in development) must not double the comments.
            const open = get().editing[threadId];

            if (open?.messageId === messageId) {
                set((state) => {
                    return { focusDue: { ...state.focusDue, [threadId]: true } };
                });

                return true;
            }

            const drafted = (get().drafts[threadId] ?? NONE).filter((comment) => !open?.commentIds.includes(comment.id));

            if (comments.length + drafted.length > MAX_DRAFT_COMMENTS) {
                return false;
            }

            const reopened = comments.map((comment) => {
                return { ...comment, id: crypto.randomUUID() };
            });

            set((state) => {
                return {
                    drafts: { ...state.drafts, [threadId]: [...reopened, ...drafted] },
                    editing: { ...state.editing, [threadId]: { commentIds: reopened.map((comment) => comment.id), messageId } },
                    focusDue: { ...state.focusDue, [threadId]: true },
                };
            });

            return true;
        },
        stopEditing: (threadId) => {
            set((state) => {
                return { editing: without(state.editing, threadId) };
            });
        },
        remove: (threadId, id) => {
            set((state) => {
                const { [threadId]: current = NONE, ...rest } = state.drafts;
                const kept = current.filter((comment) => comment.id !== id);

                return {
                    drafts: kept.length === 0 ? rest : { ...rest, [threadId]: kept },
                    ...(kept.length === 0 && { editing: without(state.editing, threadId) }),
                };
            });
        },
    };
});

/** A thread's draft; the same array until it changes. */
export const useDiffDraft = (threadId: string): ReadonlyArray<DiffComment> => useDiffCommentStore((state) => state.drafts[threadId] ?? NONE);

/** True while a thread's draft holds as many comments as it may. */
export const useDiffDraftFull = (threadId: string): boolean => useDiffCommentStore((state) => (state.drafts[threadId]?.length ?? 0) >= MAX_DRAFT_COMMENTS);

/** The earlier message a thread's draft takes the place of, if any. */
export const useEditedReviewMessage = (threadId: string): string | undefined => useDiffCommentStore((state) => state.editing[threadId]?.messageId);
