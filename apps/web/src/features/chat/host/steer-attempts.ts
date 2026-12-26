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
    /** The words may have been taken although the answer never came (`unreachable`): they come back with a warning, and sending them again is the person's explicit act. */
    mayBeTaken?: boolean;
    /** Why the words come back: `failed` (the computer never took the call) or the code of the refusal the request got. */
    reason?: string;
    /** The order the words were sent in, across every steer of the page: words given back later are put back in this order. */
    seq: number;
    /** `sending`: the request is out. `waiting`: the call is made, and its outcome is read. `returned`: the words are to go back to the box. */
    state: "returned" | "sending" | "waiting";
    words: string;
}

interface Restored {
    seq: number;
    words: string;
}

const useSteerStore = create<{
    ids: Readonly<Record<string, string>>;
    /** The words already put back in the thread's box, in send order, while the box still starts with them. */
    restored: Readonly<Record<string, ReadonlyArray<Restored>>>;
    /** How many steers were begun: their order, across every thread. */
    started: number;
    steers: Readonly<Record<string, ReadonlyArray<Steer>>>;
}>()((set) => {
    onSessionSwitchClear((phase) => {
        if (phase === "before") {
            return;
        }

        set({ ids: {}, restored: {}, steers: {} });
    });

    return { ids: {}, restored: {}, started: 0, steers: {} };
});

const LEADING_BREAK = /^\n\n/u;

const NONE: ReadonlyArray<Steer> = [];

const keyOf = (threadId: string, text: string): string => `${threadId}\n${text}`;

/** Whether `box` is `words` or begins with them as a paragraph of its own: words put back beside a draft are still the words of their earlier try. */
const isHeldIn = (box: string, words: string): boolean => box === words || box.startsWith(`${words}\n\n`);

/**
 * Forgets the ids of the thread's other words, once these are the ones being sent or written: an id outlives only the words it was made for and their
 * immediate retry, also while the box holds them as its first paragraph with a draft after them. Words being sent now are never forgotten here.
 */
export const forgetOtherSteerAttempts = (threadId: string, ...keepTexts: string[]): void => {
    const prefix = `${threadId}\n`;

    useSteerStore.setState(({ ids }) => {
        const kept = Object.entries(ids).filter(([key]) => !key.startsWith(prefix) || keepTexts.some((box) => isHeldIn(box, key.slice(prefix.length))));

        return kept.length === Object.keys(ids).length ? {} : { ids: Object.fromEntries(kept) };
    });
};

/**
 * The words of an earlier try, never answered as taken or refused, that the box begins with and holds beside more: they go out again under their own id, alone,
 * and never inside a new message with the draft. Nothing when the box is those words alone (their retry is the box's own send) or no try waits.
 */
export const heldSteerPrefix = (threadId: string, box: string): string | undefined => {
    const prefix = `${threadId}\n`;
    const held = Object.keys(useSteerStore.getState().ids)
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length))
        .filter((words) => words !== box && isHeldIn(box, words));

    return held.toSorted((a, b) => b.length - a.length)[0];
};

/** The id for sending `text` into the thread's running turn: the one an earlier unanswered try used, else a new one. */
export const steerRequestId = (threadId: string, text: string): string => {
    // Other words' ids are forgotten as these begin: an id is for its own words and their immediate retry.
    forgetOtherSteerAttempts(threadId, text);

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

    const seq = useSteerStore.getState().started + 1;

    useSteerStore.setState({ started: seq });
    setSteers(threadId, (steers) => [...steers, { id, seq, state: "sending", words }]);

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

/** The words did not go in: they wait to go back to the box of their thread, with why. */
export const returnSteer = (threadId: string, id: string, reason = "failed", mayBeTaken = false): void => {
    setSteers(threadId, (steers) => steers.map((steer) => (steer.id === id ? { ...steer, mayBeTaken, reason, state: "returned" } : steer)));
};

const joined = (list: ReadonlyArray<Restored>): string => list.map((entry) => entry.words).join("\n\n");

/**
 * Puts the words that wait to go back into `box`: ahead of what was typed since, and in the order they were sent, also with words an earlier give-back already put
 * there while the box still starts with them. Returns the new box and why, or nothing when no words wait. The words are then forgotten.
 */
export const mergeReturnedSteers = (threadId: string, box: string): { reasons: string[]; text: string } | undefined => {
    const state = useSteerStore.getState();
    const returned = (state.steers[threadId] ?? NONE).filter((steer) => steer.state === "returned");

    if (returned.length === 0) {
        return undefined;
    }

    setSteers(threadId, (all) => all.filter((steer) => steer.state !== "returned"));

    const before = state.restored[threadId] ?? [];
    const prefix = joined(before);
    const intact = before.length > 0 && (box === prefix || box.startsWith(`${prefix}\n\n`));
    const base = intact ? before : [];
    const rest = intact ? box.slice(prefix.length).replace(LEADING_BREAK, "") : box;
    const all = [
        ...base,
        ...returned.map(({ seq, words }) => {
            return { seq, words };
        }),
    ].toSorted((a, b) => a.seq - b.seq);
    const text = [joined(all), rest].filter((part) => part.trim() !== "").join("\n\n");

    useSteerStore.setState(({ restored }) => {
        return { restored: { ...restored, [threadId]: all } };
    });

    return { reasons: returned.map((steer) => steer.reason ?? "failed"), text };
};
