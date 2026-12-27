"use client";

/**
 * The comment boxes that are open on host turns' diffs and what is typed in them. In memory, like the draft (`diff-comments-store.ts`): the text
 * survives closing the diff, starting a comment in another file and moving between chats, not a reload.
 */

import { create } from "zustand";

export interface BoxLines {
    anchor: number;
    head: number;
}

interface CommentBox {
    /** The box was opened, or asked for again: it takes the focus once. */
    isFocusDue: boolean;
    /** Another comment was started where this one is unfinished: the box says why it did not open. */
    isRefused: boolean;
    /** The file's lines the comment is on, by position; absent for the whole file. */
    lines?: BoxLines;
    text: string;
}

/** Names a box: one for the lines and one for the whole of each file (`place`) of a turn's diff. */
export const boxKey = (threadId: string, messageId: string, place: string, path: string): string => [threadId, messageId, place, path].join("\u{0}");

interface UnfinishedCommentsStore {
    boxes: Record<string, CommentBox>;
    close: (key: string) => void;
    focused: (key: string) => void;
    /** Opens the box, or moves an empty one to these lines. One with text in it stays as it is, takes the focus and says why. */
    open: (key: string, lines?: BoxLines) => void;
    write: (key: string, text: string) => void;
}

export const useUnfinishedCommentsStore = create<UnfinishedCommentsStore>((set) => {
    return {
        boxes: {},
        close: (key) => {
            set((state) => {
                return { boxes: Object.fromEntries(Object.entries(state.boxes).filter(([other]) => other !== key)) };
            });
        },
        focused: (key) => {
            set((state) => {
                const box = state.boxes[key];

                return box ? { boxes: { ...state.boxes, [key]: { ...box, isFocusDue: false } } } : state;
            });
        },
        open: (key, lines) => {
            set((state) => {
                const box = state.boxes[key];

                if (box === undefined || box.text.trim() === "") {
                    return { boxes: { ...state.boxes, [key]: { isFocusDue: true, isRefused: false, lines, text: "" } } };
                }

                const isSame = box.lines?.anchor === lines?.anchor && box.lines?.head === lines?.head;

                return { boxes: { ...state.boxes, [key]: { ...box, isFocusDue: true, isRefused: !isSame } } };
            });
        },
        write: (key, text) => {
            set((state) => {
                const box = state.boxes[key];

                return { boxes: { ...state.boxes, [key]: { isFocusDue: false, ...box, isRefused: false, text } } };
            });
        },
    };
});
