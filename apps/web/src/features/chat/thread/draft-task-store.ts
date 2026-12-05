import type { RefObject } from "react";
import { createContext } from "react";
import { create } from "zustand";

import { COMPOSER_INPUT } from "@/features/chat/split/focus-composer";
import type { TaskFormValues } from "@/features/tasks/lib/task-board";

/** The composer whose row and host these are: a request belongs to the composer that issued it, so split panes never share one. */
export const DraftTaskOwnerContext = createContext<string | undefined>(undefined);

export interface DraftTaskRequest {
    /** The composer's text when the chip was pressed. */
    draft: string;
    /** The composer (see {@link DraftTaskOwnerContext}) that issued the request. */
    owner: string;
    projectId: string | undefined;
    /** Names this request: a result for any other token is stale and dropped. */
    token: number;
    /** The signed-in user, known by the time the chip can be pressed. */
    userId: string;
}

interface DraftTaskStore {
    ask: (request: Omit<DraftTaskRequest, "token">) => void;
    /** Closes the form `token` opened; a late close from an earlier form leaves a newer one alone. */
    close: (token: number) => void;
    detach: (owner: string) => void;
    /** Counts account switches (`reset`): an outcome that started under an earlier count is dropped. */
    epoch: number;
    /** Opens the form for `token`, only while that request is still the current one; the form is `owner`'s. */
    open: (token: number, owner: string, prefill: Partial<TaskFormValues>) => void;
    prefill: Partial<TaskFormValues> | undefined;
    /** The composer the open form belongs to. */
    prefillOwner: string | undefined;
    /** The request the open form belongs to. */
    prefillToken: number | undefined;
    /** The request being read, until its prefill is ready. */
    reading: boolean;
    /** The composer whose request is being read. */
    readingOwner: string | undefined;
    request: DraftTaskRequest | undefined;
    /** Drops the pending request and the open form (an account switch, a left composer); a late result is then ignored. */
    reset: () => void;
    token: number;
}

/**
 * The task being started from a draft. It lives outside the row that holds the chip, so a mode change or a send that hides the
 * row while the project is read still ends in the open form; leaving the composer or switching account drops it.
 */
export const useDraftTaskStore = create<DraftTaskStore>()((set, get) => {
    const cleared = {
        prefill: undefined,
        prefillOwner: undefined,
        prefillToken: undefined,
        reading: false,
        readingOwner: undefined,
        request: undefined,
    } as const;

    return {
        ask: (request) => {
            if (get().reading) {
                return;
            }

            const token = get().token + 1;

            set({ reading: true, readingOwner: request.owner, request: { ...request, token }, token });
        },
        close: (token) => {
            if (get().prefillToken === token) {
                set({ prefill: undefined, prefillOwner: undefined, prefillToken: undefined });
            }
        },
        detach: (owner) => {
            // Only what this composer issued or shows: another pane's request and form are left alone.
            if (get().readingOwner === owner || get().prefillOwner === owner) {
                set({ ...cleared, token: get().token + 1 });
            }
        },
        open: (token, owner, prefill) => {
            if (get().token === token) {
                set({ prefill, prefillOwner: owner, prefillToken: token, reading: false, readingOwner: undefined, request: undefined });
            }
        },
        epoch: 0,
        prefill: undefined,
        prefillOwner: undefined,
        prefillToken: undefined,
        reading: false,
        readingOwner: undefined,
        request: undefined,
        reset: () => set({ ...cleared, epoch: get().epoch + 1, token: get().token + 1 }),
        token: 0,
    };
});

/** The "Add to task" button that asked for the form, set when it is pressed. */
export const draftTaskTrigger: { element: HTMLElement | null } = { element: null };

/**
 * Where focus goes when the task form closes (the mobile sheet has no trigger of its own to return to): the button that opened it,
 * or the composer's input once the row holding the button is gone.
 */
export const draftTaskReturnFocus: RefObject<HTMLElement | null> = {
    get current(): HTMLElement | null {
        const button = draftTaskTrigger.element;

        return button?.isConnected ? button : document.querySelector<HTMLElement>(COMPOSER_INPUT);
    },
    set current(_element: HTMLElement | null) {
        // Read only: the element is whichever of the two is on the page when the form closes.
    },
};
