import type { RefObject } from "react";
import { create } from "zustand";

import { COMPOSER_INPUT } from "@/features/chat/split/focus-composer";
import type { TaskFormValues } from "@/features/tasks/lib/task-board";

export interface DraftTaskRequest {
    /** The composer's text when the chip was pressed. */
    draft: string;
    projectId: string | undefined;
    /** Names this request: a result for any other token is stale and dropped. */
    token: number;
    /** The signed-in user, known by the time the chip can be pressed. */
    userId: string;
}

interface DraftTaskStore {
    ask: (request: Omit<DraftTaskRequest, "token">) => void;
    /** A composer context mounted: requests belong to it until it unmounts. */
    attach: (owner: string) => void;
    /** Closes the form `token` opened; a late close from an earlier form leaves a newer one alone. */
    close: (token: number) => void;
    detach: (owner: string) => void;
    /** Counts account switches (`reset`): an outcome that started under an earlier count is dropped. */
    epoch: number;
    /** Opens the form for `token`, only while that request is still the current one. */
    open: (token: number, prefill: Partial<TaskFormValues>) => void;
    /** The composer context the requests belong to. */
    owner: string | undefined;
    prefill: Partial<TaskFormValues> | undefined;
    /** The request the open form belongs to. */
    prefillToken: number | undefined;
    /** The request being read, until its prefill is ready. */
    reading: boolean;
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
    const cleared = { prefill: undefined, prefillToken: undefined, reading: false, request: undefined } as const;

    return {
        ask: (request) => {
            if (get().reading) {
                return;
            }

            const token = get().token + 1;

            set({ reading: true, request: { ...request, token }, token });
        },
        attach: (owner) => set({ owner }),
        close: (token) => {
            if (get().prefillToken === token) {
                set({ prefill: undefined, prefillToken: undefined });
            }
        },
        detach: (owner) => {
            if (get().owner === owner) {
                set({ ...cleared, owner: undefined, token: get().token + 1 });
            }
        },
        open: (token, prefill) => {
            if (get().token === token) {
                set({ prefill, prefillToken: token, reading: false, request: undefined });
            }
        },
        epoch: 0,
        owner: undefined,
        prefill: undefined,
        prefillToken: undefined,
        reading: false,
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
