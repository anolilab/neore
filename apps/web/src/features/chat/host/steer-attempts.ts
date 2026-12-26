import { create } from "zustand";

import { onSessionSwitchClear } from "../split/composer-drafts";

/**
 * Words sent into the turn that runs ("Add to this turn"), by thread and beyond the box: the box goes when another chat is opened, and the answer to what it
 * sent, or the computer's word on the call it made, can come after that. Cleared when the account goes, like `split/direct-sends.ts`.
 *
 * Two things are kept apart. The request id of the text: `/hosts/send` treats a repeated id as the same message, so a retry after a lost answer is not a second
 * instruction, and the id stays until an answer settles it. And the steers themselves, with what became of each: one that was sent and whose call is waited
 * for, one the computer never took (its words go back to the box, in the order they were sent), one that is out and not answered yet.
 */
interface Steer {
    /** The backend's id of the call that carries the words, once it answered. */
    callId?: string;
    id: string;
    /** `sending`: the request is out. `waiting`: the call is made, and its outcome is read. `returned`: the words are to go back to the box. */
    state: "returned" | "sending" | "waiting";
    words: string;
}

const useSteerStore = create<{ ids: Readonly<Record<string, string>>; steers: Readonly<Record<string, ReadonlyArray<Steer>>> }>()((set) => {
    onSessionSwitchClear((phase) => {
        if (phase === "before") {
            return;
        }

        set({ ids: {}, steers: {} });
    });

    return { ids: {}, steers: {} };
});

const NONE: ReadonlyArray<Steer> = [];

const keyOf = (threadId: string, text: string): string => `${threadId}\n${text}`;

/** The id for sending `text` into the thread's running turn: the one an earlier unanswered try used, else a new one. */
export const steerRequestId = (threadId: string, text: string): string => {
    const key = keyOf(threadId, text);
    const known = useSteerStore.getState().ids[key];

    if (known !== undefined) {
        return known;
    }

    const id = crypto.randomUUID();

    useSteerStore.setState(({ ids }) => {
        return { ids: { ...ids, [key]: id } };
    });

    return id;
};

/** Whether an earlier try of these words into the thread's turn was never answered as taken or refused: the backend may have them. */
export const hasSteerAttempt = (threadId: string, text: string): boolean => useSteerStore.getState().ids[keyOf(threadId, text)] !== undefined;

/** The words were taken, or refused for good: the next send of them is a new message. */
export const settleSteerRequest = (threadId: string, text: string): void => {
    useSteerStore.setState(({ ids }) => {
        const key = keyOf(threadId, text);

        return { ids: Object.fromEntries(Object.entries(ids).filter(([known]) => known !== key)) };
    });
};

const setSteers = (threadId: string, update: (steers: ReadonlyArray<Steer>) => ReadonlyArray<Steer>): void => {
    useSteerStore.setState(({ steers }) => {
        return { steers: { ...steers, [threadId]: update(steers[threadId] ?? NONE) } };
    });
};

/** The thread's steers, in the order they were sent. */
export const useSteers = (threadId: string): ReadonlyArray<Steer> => useSteerStore((state) => state.steers[threadId] ?? NONE);

/** Words are on their way into the turn: kept until the request is answered, so a box that goes meanwhile loses nothing. */
export const beginSteer = (threadId: string, words: string): string => {
    const id = crypto.randomUUID();

    setSteers(threadId, (steers) => [...steers, { id, state: "sending", words }]);

    return id;
};

/** The backend made the call: its outcome is read until the computer is known to have taken it. */
export const trackSteer = (threadId: string, id: string, callId: string): void => {
    setSteers(threadId, (steers) => steers.map((steer) => (steer.id === id ? { ...steer, callId, state: "waiting" } : steer)));
};

/** The words are the agent's, or no longer the person's to get back: forgotten. */
export const dropSteer = (threadId: string, id: string): void => {
    setSteers(threadId, (steers) => steers.filter((steer) => steer.id !== id));
};

/** The words did not go in: they wait to go back to the box of their thread. */
export const returnSteer = (threadId: string, id: string): void => {
    setSteers(threadId, (steers) => steers.map((steer) => (steer.id === id ? { ...steer, state: "returned" } : steer)));
};

/** The words to go back to the box, oldest first, which are then forgotten. */
export const takeReturnedSteers = (threadId: string): string[] => {
    const steers = useSteerStore.getState().steers[threadId] ?? NONE;
    const returned = steers.filter((steer) => steer.state === "returned");

    if (returned.length > 0) {
        setSteers(threadId, (all) => all.filter((steer) => steer.state !== "returned"));
    }

    return returned.map((steer) => steer.words);
};
