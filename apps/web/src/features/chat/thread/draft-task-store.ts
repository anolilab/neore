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

/** What one composer has going: the request being read and the form it opened. */
export interface DraftTaskEntry {
    /** Why the prefill left something out, shown in the form beside the project field. */
    note?: string;
    prefill?: Partial<TaskFormValues>;
    /** The request the open form belongs to. */
    prefillToken?: number;
    /** A request is being read, until its prefill is ready. */
    reading: boolean;
    /** The request not yet taken by the host. */
    request?: DraftTaskRequest;
    /** Names the request being read: a result for any other token is stale and dropped. */
    token: number;
}

interface DraftTaskStore {
    ask: (request: Omit<DraftTaskRequest, "token">) => void;
    /** Closes the form `token` opened for `owner`; a late close from an earlier form leaves a newer one alone. */
    close: (owner: string, token: number) => void;
    /** Drops what `owner` issued or shows, and nothing of another composer's. */
    detach: (owner: string) => void;
    /** One entry per composer, so split panes never share a request or a form. */
    entries: Record<string, DraftTaskEntry | undefined>;
    /** Counts account switches (`reset`): an outcome that started under an earlier count is dropped. */
    epoch: number;
    /** Whether `token` is still `owner`'s current request. */
    isCurrent: (owner: string, token: number) => boolean;
    /** Opens `owner`'s form for `token`, only while that request is still current. */
    open: (token: number, owner: string, prefill: Partial<TaskFormValues>, note?: string) => void;
    /** Drops every composer's request and form (an account switch); a late result is then ignored. */
    reset: () => void;
    /** The host has taken `owner`'s request: it is being read now. */
    take: (owner: string) => void;
    /** The last token handed out. */
    token: number;
}

/**
 * The tasks being started from drafts, by composer. They live outside the row that holds the chip, so a mode change or a send that
 * hides the row while the project is read still ends in the open form; leaving the composer or switching account drops them.
 */
export const useDraftTaskStore = create<DraftTaskStore>()((set, get) => {
    const put = (owner: string, entry: DraftTaskEntry | undefined) => {
        const entries = { ...get().entries };

        if (entry === undefined) {
            delete entries[owner];
        } else {
            entries[owner] = entry;
        }

        set({ entries });
    };

    return {
        ask: (request) => {
            const entry = get().entries[request.owner];

            if (entry?.reading) {
                return;
            }

            const token = get().token + 1;

            set({ token });
            put(request.owner, { ...entry, reading: true, request: { ...request, token }, token });
        },
        close: (owner, token) => {
            const entry = get().entries[owner];

            if (entry?.prefillToken === token) {
                put(owner, { reading: entry.reading, token: entry.token });
            }
        },
        detach: (owner) => {
            if (get().entries[owner] !== undefined) {
                put(owner, undefined);
            }
        },
        entries: {},
        epoch: 0,
        isCurrent: (owner, token) => get().entries[owner]?.token === token,
        open: (token, owner, prefill, note) => {
            const entry = get().entries[owner];

            if (entry?.token === token) {
                put(owner, { ...(note !== undefined && { note }), prefill, prefillToken: token, reading: false, token });
            }
        },
        reset: () => set({ entries: {}, epoch: get().epoch + 1 }),
        take: (owner) => {
            const entry = get().entries[owner];

            if (entry?.request !== undefined) {
                put(owner, { ...entry, request: undefined });
            }
        },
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
