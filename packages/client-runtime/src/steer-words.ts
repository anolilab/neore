import type { HostSendError, HostSendResult } from "./host-send";

/**
 * Words sent into the turn that runs ("Add to this turn"), by thread and beyond the box, for the web and the phone alike: a box goes when another chat is opened, and the
 * answer to what it sent, or the computer's word on the call it made, can come after that.
 *
 * Two things are kept apart. The request id of the text: `/hosts/send` treats a repeated id as the same message, so a retry after a lost answer is not a second
 * instruction, and the id stays until an answer settles it. And the steers themselves, with what became of each: one that was sent and whose call is waited for, one
 * the computer never took (its words go back to the box, in the order they were sent), one that is out and not answered yet.
 */
export interface Steer {
    /** The backend's id of the call that carries the words, once it answered. */
    callId?: string;
    id: string;
    /** The words may have been taken although the answer never came: they come back with a warning, and they are only ever sent again under their own request id. */
    mayBeTaken?: boolean;
    /** Why the words come back: `failed` (the computer never took the call) or the code of the refusal the request got. */
    reason?: string;
    /** The order the words were sent in, across every steer: words given back later are put back in this order. */
    seq: number;
    /** `sending`: the request is out. `waiting`: the call is made, and its outcome is read. `returned`: the words are to go back to the box. */
    state: "returned" | "sending" | "waiting";
    /** When the backend made the call (set with `callId`): how long its outcome is waited for ({@link STEER_WATCH_MS}). */
    trackedAt?: number;
    words: string;
}

interface Restored {
    seq: number;
    words: string;
}

/**
 * What the backend says of a call made for words added to a turn (`getHostSteerDelivery`): whether the computer took it and, from a computer that reports it,
 * what the agent did with the words (`applied`, `handed_back`, `dropped`). `delivered` alone says no more than that the computer has the call.
 */
export type SteerDelivery = "applied" | "delivered" | "dropped" | "failed" | "handed_back" | "pending" | "unknown";

/** What the agent did with words added to a turn, as the sender is told. */
const STEER_VERDICTS = ["applied", "handed_back", "dropped"] as const;

export type SteerVerdict = (typeof STEER_VERDICTS)[number];

/** The verdict a delivery states, or `undefined` while it states none (a computer that reports nothing never does). */
export const steerVerdictOf = (delivery: SteerDelivery | null | undefined): SteerVerdict | undefined => STEER_VERDICTS.find((verdict) => verdict === delivery);

/** How long a call the computer has taken is watched for what became of its words: a turn can run a tool for a long time before the agent's next safe point. */
export const STEER_WATCH_MS = 20 * 60_000;

/**
 * How long after its turn ends a call that is only `delivered` is still waited on: the computer posts what it did with words that did not go in (`handed_back`,
 * `dropped`) after the turn's end can have been recorded (it waits for the fork hold first), so an end is not yet an answer. A computer that reports nothing
 * never answers, and is forgotten without a word once this has passed.
 */
export const STEER_GRACE_MS = 2 * 60_000;

/** The turn a steer was added to, as the client sees it: whether it runs (or is not known yet, which counts as running), and when it was last seen to end. */
export interface SteerTurn {
    endedAt?: number;
    isRunning: boolean;
}

/** Whether a steer whose call was `delivered` is still waited on: while its turn runs, and for a while after it ends, within what a turn takes. */
export const steerStillWatched = (steer: Pick<Steer, "trackedAt">, now: number, turn: SteerTurn): boolean => {
    if (steer.trackedAt === undefined || now - steer.trackedAt >= STEER_WATCH_MS) {
        return false;
    }

    return turn.isRunning || (turn.endedAt !== undefined && now - turn.endedAt < STEER_GRACE_MS);
};

/** What to do with a steer once the backend has said what it did of its call. */
export type SteerSettled = { kind: "drop" } | { kind: "give_back" } | { kind: "verdict"; verdict: SteerVerdict } | { kind: "wait" };

/**
 * The one judgement of a delivery, for the web and the phone: `pending` waits; the agent's verdict is told and the steer forgotten; a call the computer never took
 * gives its words back; and a call that is only `delivered` is waited on while its turn runs and shortly after, since a computer that says no more never will, and is
 * then forgotten without a word. Anything else, a value this build does not know included, is forgotten: it must never leave the steer waiting and read every 2 seconds.
 */
export const settleDelivery = (delivery: SteerDelivery | null | undefined, steer: Pick<Steer, "trackedAt">, now: number, turn: SteerTurn): SteerSettled => {
    if (!delivery || delivery === "pending") {
        return { kind: "wait" };
    }

    const verdict = steerVerdictOf(delivery);

    if (verdict !== undefined) {
        return { kind: "verdict", verdict };
    }

    if (givesBackWords(delivery)) {
        return { kind: "give_back" };
    }

    return delivery === "delivered" && steerStillWatched(steer, now, turn) ? { kind: "wait" } : { kind: "drop" };
};

/**
 * What a refusal of the add is judged by before the backend looks for the first try: such an answer says nothing of whether an earlier one was taken. The same
 * set as the ordinary send's, and `not_allowed`, which the steer is refused with before anything is queued.
 */
const BEFORE_REPEAT_CHECK: ReadonlySet<string> = new Set(["malformed", "not_allowed", "not_authenticated", "not_configured", "not_found", "too_large"]);

/**
 * Whether the words may be in the turn although this refusal came: a lost answer, or an answer that does not read the first try when there was one (`tried`).
 * Such words keep their request id, and are only sent again under it.
 */
export const steerMayBeTaken = (error: HostSendError, tried: boolean): boolean => error === "unreachable" || (tried && BEFORE_REPEAT_CHECK.has(error));

/** Whether the computer's word on a steer's call gives its words back to the box: only `failed` does; `unknown` never does, since the agent may have them. */
export const givesBackWords = (delivery: SteerDelivery | null | undefined): boolean => delivery === "failed";

const BREAK = "\n\n";

/**
 * `box` with `words` taken out where they stand as a paragraph of their own (the whole box, or its first, middle or last paragraph), or `undefined` when they do
 * not stand so. Words given back beside a draft, or beside other given-back words, are still the words of their earlier try wherever they landed.
 */
export const withoutParagraph = (box: string, words: string): string | undefined => {
    if (words === "") {
        return undefined;
    }

    if (box === words) {
        return "";
    }

    if (box.startsWith(`${words}${BREAK}`)) {
        return box.slice(words.length + BREAK.length);
    }

    if (box.endsWith(`${BREAK}${words}`)) {
        return box.slice(0, box.length - words.length - BREAK.length);
    }

    const at = box.indexOf(`${BREAK}${words}${BREAK}`);

    return at === -1 ? undefined : `${box.slice(0, at)}${BREAK}${box.slice(at + BREAK.length + words.length + BREAK.length)}`;
};

/** Whether `box` holds `words` as a paragraph of its own. */
const isHeldIn = (box: string, words: string): boolean => withoutParagraph(box, words) !== undefined;

/** `box` with what was sent taken off its front, when it is still there: what was typed after it stays. Otherwise the box as it is. */
export const withoutSentPrefix = (box: string, sent: string): string => (box.startsWith(sent) ? box.slice(sent.length).trimStart() : box);

/** `box` with `words` taken out: where they stand as a paragraph of their own, else off its front. What is around them stays. */
export const withoutAddedWords = (box: string, words: string): string => withoutParagraph(box, words) ?? withoutSentPrefix(box.trimStart(), words);

/** `words` as a paragraph after `current` (or alone, when there is none). */
export const appendParagraph = (current: string | undefined, words: string): string =>
    current === undefined || current === "" ? words : `${current}${BREAK}${words}`;

/** `words` as a paragraph ahead of what is in the box, which it leaves as it is; alone when the box is empty. */
export const prependParagraph = (words: string, box: string): string => (box.trim() === "" ? words : `${words}${BREAK}${box}`);

const LEADING_BREAK = /^\n\n/u;

const joined = (list: ReadonlyArray<Restored>): string => list.map((entry) => entry.words).join("\n\n");

/** How an add ended, for the caller to put right on its own screen. */
export type AddedToTurn =
    | { callId?: string; kind: "added"; steerId: string }
    | { error: HostSendError; kind: "refused"; mayBeTaken: boolean; steerId: string }
    | { kind: "turn_over"; steerId: string };

const NONE: ReadonlyArray<Steer> = [];

/**
 * The store of the steers of one app. Framework-free: a screen reads it through `subscribe` and `steersOf` (a new array only when that thread's steers changed).
 * `clear` is for the account going. `newId` makes ids (the phone has no `crypto.randomUUID`).
 */
export const createSteerWords = (newId: () => string) => {
    let ids: Readonly<Record<string, string>> = {};
    let restored: Readonly<Record<string, ReadonlyArray<Restored>>> = {};
    let steers: Readonly<Record<string, ReadonlyArray<Steer>>> = {};
    let started = 0;
    const listeners = new Set<() => void>();

    const keyOf = (threadId: string, text: string): string => `${threadId}\n${text}`;
    const notify = (): void => {
        for (const listener of listeners) {
            listener();
        }
    };
    const setSteers = (threadId: string, update: (current: ReadonlyArray<Steer>) => ReadonlyArray<Steer>): void => {
        steers = { ...steers, [threadId]: update(steers[threadId] ?? NONE) };
        notify();
    };

    /**
     * Forgets the ids of the thread's other words, once these are the ones being sent or written: an id outlives only the words it was made for and their immediate
     * retry, also while the box holds them as its first paragraph with a draft after them. Words being sent now are never forgotten here.
     */
    const forgetOthers = (threadId: string, ...keepTexts: string[]): void => {
        const prefix = `${threadId}\n`;
        const kept = Object.entries(ids).filter(([key]) => !key.startsWith(prefix) || keepTexts.some((box) => isHeldIn(box, key.slice(prefix.length))));

        if (kept.length !== Object.keys(ids).length) {
            ids = Object.fromEntries(kept);
        }
    };

    /**
     * The id for sending `text` into the thread's running turn: the one an earlier unanswered try used, else a new one. `keep`: other texts the app still
     * holds (the web's plan card beside its message box), whose ids stay for their own retry.
     */
    const requestId = (threadId: string, text: string, keep: ReadonlyArray<string> = []): string => {
        forgetOthers(threadId, text, ...keep);

        const key = keyOf(threadId, text);
        const known = ids[key];

        if (known !== undefined) {
            return known;
        }

        const id = newId();

        ids = { ...ids, [key]: id };

        return id;
    };

    /** Whether an earlier try of these words was never answered as taken or refused: the backend may have them. */
    const hasAttempt = (threadId: string, text: string): boolean => ids[keyOf(threadId, text)] !== undefined;

    /**
     * The words of an earlier try, never answered as taken or refused, that the box holds as a paragraph of its own beside more: they go out again under their own id,
     * alone, and never inside a new message with the rest. Nothing when the box is those words alone (their retry is the box's own send) or no try waits.
     */
    const heldIn = (threadId: string, box: string): string | undefined => {
        const prefix = `${threadId}\n`;
        const held = Object.keys(ids)
            .filter((key) => key.startsWith(prefix))
            .map((key) => key.slice(prefix.length))
            .filter((words) => words !== box && isHeldIn(box, words));

        return held.toSorted((a, b) => b.length - a.length)[0];
    };

    /** The words were taken, or refused for good: the next send of them is a new message. */
    const settle = (threadId: string, text: string): void => {
        const key = keyOf(threadId, text);

        ids = Object.fromEntries(Object.entries(ids).filter(([known]) => known !== key));
    };

    /** Words are on their way into the turn: kept until the request is answered, so a box that goes meanwhile loses nothing. */
    const begin = (threadId: string, words: string): string => {
        const id = newId();

        started += 1;
        setSteers(threadId, (current) => [...current, { id, seq: started, state: "sending", words }]);

        return id;
    };

    /** The backend made the call: its outcome is read until the computer is known to have taken it. */
    const track = (threadId: string, id: string, callId: string): void => {
        setSteers(threadId, (current) => current.map((steer) => (steer.id === id ? { ...steer, callId, state: "waiting", trackedAt: Date.now() } : steer)));
    };

    /** The words are the agent's, or no longer the person's to get back: forgotten. */
    const drop = (threadId: string, id: string): void => {
        setSteers(threadId, (current) => current.filter((steer) => steer.id !== id));
    };

    /** The words did not go in: they wait to go back to the box of their thread, with why. */
    const giveBack = (threadId: string, id: string, reason = "failed", mayBeTaken = false): void => {
        setSteers(threadId, (current) => current.map((steer) => (steer.id === id ? { ...steer, mayBeTaken, reason, state: "returned" } : steer)));
    };

    /**
     * Puts the words that wait to go back into `box`: ahead of what was typed since, and in the order they were sent, also with words an earlier give-back already put
     * there while the box still starts with them. Returns the new box and why, or nothing when no words wait. The words are then forgotten.
     */
    const mergeReturned = (threadId: string, box: string): { reasons: string[]; text: string } | undefined => {
        const returned = (steers[threadId] ?? NONE).filter((steer) => steer.state === "returned");

        if (returned.length === 0) {
            return undefined;
        }

        setSteers(threadId, (current) => current.filter((steer) => steer.state !== "returned"));

        const before = restored[threadId] ?? [];
        const prefix = joined(before);
        const intact = before.length > 0 && (box === prefix || box.startsWith(`${prefix}${BREAK}`));
        const base = intact ? before : [];
        const rest = intact ? box.slice(prefix.length).replace(LEADING_BREAK, "") : box;
        const all = [
            ...base,
            ...returned.map(({ seq, words }) => {
                return { seq, words };
            }),
        ].toSorted((a, b) => a.seq - b.seq);

        restored = { ...restored, [threadId]: all };

        return { reasons: returned.map((steer) => steer.reason ?? "failed"), text: [joined(all), rest].filter((part) => part.trim() !== "").join("\n\n") };
    };

    /** The words that came back and that nobody wants any more are forgotten, ids included. */
    const discardReturned = (threadId: string): void => {
        setSteers(threadId, (current) => current.filter((steer) => steer.state !== "returned"));
    };

    /**
     * Sends words into the thread's turn and keeps what became of them: taken (their call is waited for), the turn is over (the caller sends them the ordinary way),
     * or refused (kept under their id when they may be in the turn). The caller drops or gives back the steer by `steerId` once it has put its screen right.
     */
    const add = async ({
        keep,
        send,
        threadId,
        words,
    }: {
        keep?: ReadonlyArray<string>;
        send: (input: { requestId: string; steer: true; text: string; threadId: string }) => Promise<HostSendResult>;
        threadId: string;
        words: string;
    }): Promise<AddedToTurn> => {
        // An earlier try of these words was never answered: an answer that does not read the first try says nothing of it.
        const tried = hasAttempt(threadId, words);
        const steerId = begin(threadId, words);
        // A send that throws says nothing of whether the backend took the words: it reads as a lost answer, so the words keep their id and the steer is not left `sending`.
        const result = await send({ requestId: requestId(threadId, words, keep), steer: true, text: words, threadId }).catch((): HostSendResult => {
            return { error: "unreachable", ok: false };
        });

        if (result.ok) {
            settle(threadId, words);

            if (result.callId === undefined) {
                drop(threadId, steerId);

                return { kind: "added", steerId };
            }

            track(threadId, steerId, result.callId);

            return { callId: result.callId, kind: "added", steerId };
        }

        if (result.error === "turn_not_running") {
            settle(threadId, words);

            return { kind: "turn_over", steerId };
        }

        const mayBeTaken = steerMayBeTaken(result.error, tried);

        if (!mayBeTaken) {
            settle(threadId, words);
        }

        return { error: result.error, kind: "refused", mayBeTaken, steerId };
    };

    return {
        add,
        begin,
        clear: (): void => {
            ids = {};
            restored = {};
            steers = {};
            notify();
        },
        discardReturned,
        drop,
        forgetOthers,
        giveBack,
        hasAttempt,
        heldIn,
        mergeReturned,
        requestId,
        settle,
        steersOf: (threadId: string): ReadonlyArray<Steer> => steers[threadId] ?? NONE,
        subscribe: (listener: () => void): (() => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
        track,
    };
};

export type SteerWords = ReturnType<typeof createSteerWords>;
