import type { DiffComment } from "@neore/client-runtime";
import { MAX_DRAFT_COMMENTS } from "@neore/client-runtime";
import { useSyncExternalStore } from "react";

import type { ReturnedPrompts } from "../returned-prompts";

/** What a comment is on: lines of a file in one reply's diff, or the whole file. */
export type CommentPlace = Pick<DiffComment, "messageId" | "path" | "range">;

/** The comment being written. */
export interface CommentBox {
    /** The drafted comment it changes, if it changes one. */
    commentId?: string;
    /** Closed without being dropped (Android's back): the text waits to be gone on with. */
    isOpen: boolean;
    /** Another comment was started while this one is unfinished: it opened instead. */
    isRefused: boolean;
    place: CommentPlace;
    text: string;
}

export interface ChatComments {
    box?: CommentBox;
    comments: ReadonlyArray<DiffComment>;
}

const NONE: ChatComments = { comments: [] };

/**
 * The comments drafted on a coding agent's diffs, by chat, and the one being written. In memory only: they quote the person's own files. They
 * outlive the screens and the chat, and go at sign-out (`clear`) and with a chat that is refused, whichever screen learns of it.
 */
export const createDiffComments = ({ randomId, refusals }: { randomId: () => string; refusals: Pick<ReturnedPrompts, "isRefused" | "subscribe"> }) => {
    let chats: ReadonlyMap<string, ChatComments> = new Map();
    // Each chat's message that went out and is not answered yet, and the comments it was made of: the server's answer empties the draft of
    // these, and of nothing added since.
    const sent = new Map<string, { ids: ReadonlySet<string>; text: string }>();
    const listeners = new Set<() => void>();

    const write = (next: ReadonlyMap<string, ChatComments>): void => {
        chats = next;

        for (const listener of listeners) {
            listener();
        }
    };
    const get = (chat: string): ChatComments => chats.get(chat) ?? NONE;
    const change = (chat: string, next: ChatComments): void => {
        const rest = new Map(chats);

        if (next.comments.length === 0 && next.box === undefined) {
            rest.delete(chat);
        } else {
            rest.set(chat, next);
        }

        write(rest);
    };
    const changeBox = (chat: string, update: Partial<CommentBox>): void => {
        const { box, comments } = get(chat);

        if (box !== undefined) {
            change(chat, { box: { ...box, ...update }, comments });
        }
    };

    refusals.subscribe(() => {
        const kept = [...chats].filter(([chat]) => !refusals.isRefused(chat));

        for (const chat of sent.keys()) {
            if (refusals.isRefused(chat)) {
                sent.delete(chat);
            }
        }

        if (kept.length < chats.size) {
            write(new Map(kept));
        }
    });

    return {
        /** The server has the message with this text: the comments in it leave the draft. */
        accepted: (chat: string, text: string): void => {
            const message = sent.get(chat);

            if (message?.text !== text) {
                return;
            }

            const { box, comments } = get(chat);

            sent.delete(chat);
            change(chat, { ...box !== undefined && { box }, comments: comments.filter((comment) => !message.ids.has(comment.id)) });
        },
        cancel: (chat: string): void => change(chat, { comments: get(chat).comments }),
        clear: (): void => {
            sent.clear();
            write(new Map());
        },
        close: (chat: string): void => {
            // Nothing typed is nothing to keep.
            if (get(chat).box?.text.trim() === "") {
                change(chat, { comments: get(chat).comments });
            } else {
                changeBox(chat, { isOpen: false });
            }
        },
        get,
        remove: (chat: string, id: string): void => {
            const { box, comments } = get(chat);

            change(chat, { ...box !== undefined && { box }, comments: comments.filter((comment) => comment.id !== id) });
        },
        reopen: (chat: string): void => changeBox(chat, { isOpen: true }),
        /** Puts what was written into the draft. False when the draft is full: the text stays in its box. */
        save: (chat: string): boolean => {
            const { box, comments } = get(chat);
            const text = box?.text.trim() ?? "";

            if (box === undefined || text === "") {
                return true;
            }

            // A changed comment is another one: a message on its way that holds the old words does not take the new ones along.
            const written = { ...box.place, id: randomId(), text };
            const isChange = comments.some((comment) => comment.id === box.commentId);

            if (!isChange && comments.length >= MAX_DRAFT_COMMENTS) {
                return false;
            }

            change(chat, { comments: isChange ? comments.map((comment) => (comment.id === box.commentId && written) || comment) : [...comments, written] });

            return true;
        },

        /**
         * The draft's message goes out: `accepted` says when the server has it. Answers the earlier message it takes the place of, if any: that
         * one was made of an earlier state of the draft and did not go through, and sent as well it would say the same things twice.
         */
        sending: (chat: string, text: string): string | undefined => {
            const earlier = sent.get(chat)?.text;
            const ids = get(chat).comments.map((comment) => comment.id);

            sent.set(chat, { ids: new Set(ids), text });

            return earlier === text ? undefined : earlier;
        },
        /** Opens the box for a new comment, or to change one. Unfinished text is never replaced: its own box opens and says so. */
        start: (chat: string, place: CommentPlace, comment?: DiffComment): void => {
            const { box, comments } = get(chat);

            if (box !== undefined && box.text.trim() !== "") {
                changeBox(chat, { isOpen: true, isRefused: true });

                return;
            }

            change(chat, { box: { ...comment !== undefined && { commentId: comment.id }, isOpen: true, isRefused: false, place, text: comment?.text ?? "" }, comments });
        },
        subscribe: (listener: () => void) => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        type: (chat: string, text: string): void => changeBox(chat, { text }),
    };
};

export type DiffComments = ReturnType<typeof createDiffComments>;

export const useChatComments = (store: DiffComments, chat: string): ChatComments => useSyncExternalStore(store.subscribe, () => store.get(chat));
