import { createContext, use } from "react";

/** A computer a listed chat runs on. */
export interface RowComputer {
    /** A machine nobody sits at: drawn as a server. */
    isServer: boolean;
    name: string;
}

/** What a row draws of its project. */
export interface RowProject {
    color?: string;
    icon?: string;
    title: string;
}

/**
 * What a row needs besides its own thread: the user's projects, the computers its chats run on and the model a new chat starts on.
 * The list answers both once; a row that asked its own query would add a subscription per row.
 */
export interface ThreadRowHints {
    /** The computers by id. One that is missing is not known yet (`use-computers.ts`). */
    computers: ReadonlyMap<string, RowComputer>;

    /**
     * The models a new chat starts on: the user's saved default for each kind of chat (text, image, video…) and the app's
     * chat default. A model id belongs to one kind, so a row on any of them is on its default. Unset until the user's
     * preferences have answered: no row names its model before then, so none flashes and goes.
     */
    defaultModels: ReadonlySet<string> | undefined;
    projects: ReadonlyMap<string, RowProject>;
}

export const ThreadRowHintsContext = createContext<ThreadRowHints>({ computers: new Map(), defaultModels: undefined, projects: new Map() });

/** The project whose section the row sits in, so the row does not repeat the name its section header already shows. */
export const GroupProjectContext = createContext<string | undefined>(undefined);

/** Whether the row sits in To review. Every chat at the top of that section has an unread reply, so its unread dot would say nothing. */
export const GroupToReviewContext = createContext<boolean>(false);

export const useThreadRowHints = (): ThreadRowHints => use(ThreadRowHintsContext);

export const useGroupProjectId = (): string | undefined => use(GroupProjectContext);

export const useIsInToReview = (): boolean => use(GroupToReviewContext);
