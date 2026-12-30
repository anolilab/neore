/**
 * The jumps between a person's own messages in an open chat, without React or the native list: where the reader is, which message a tap goes
 * to, and what happens while a scroll runs or older messages are still being read. One object per screen (`use-message-list.ts` feeds it).
 *
 * - A tap counts from where the last tap went, not from where the list has got to, so two quick taps move two messages.
 * - "Up" at the oldest loaded message asks for older ones until enough of the person's own are there, and goes on.
 * - The person's own scroll ends all of it: the running scroll, the steps still wanted, and the place the jump held.
 */
import type { TurnPosition, TurnView } from "@neore/chat-ui/utils/turn-target";
import { placeIn, turnTarget } from "@neore/chat-ui/utils/turn-target";

/** The list as it is scrolled now. */
export interface ListView extends TurnView {
    isOnScreen: (id: string) => boolean;
}

export interface JumpList {
    /** Whether the list holds this message: one just read is there only after the next render. */
    has: (id: string) => boolean;
    /** Keeps a message where it is on screen while heights around it change, until the person scrolls. */
    hold: (id: string) => void;
    measure: () => ListView | undefined;
    /** Settles once the scroll has ended, also when another one took its place. */
    scrollTo: (id: string) => Promise<void>;
}

/** The person's own messages among the loaded ones, oldest first, and what is known of the rest. */
export interface OwnOrder {
    /** Whether there is anything older to read. */
    hasOlder: boolean;
    ids: ReadonlyArray<string>;
    /** Whether the loaded messages are the whole chat, so that their count is the count. */
    isWhole: boolean;
}

/** What a tap came to, for a screen reader. */
export type JumpEvent = { id: string; isWhole: boolean; kind: "went"; position: number; total: number } | { kind: "failed" | "first" | "looking" | "notFound" };

export interface JumpInput {
    list: JumpList;
    onEvent: (event: JumpEvent) => void;
    /** The messages as they are now, which can be ahead of what is rendered. */
    read: () => OwnOrder;
    /** Reads older messages until these are enough, as far as one fill goes; `false` when it was stopped or could not read. */
    readOlder: (isEnough: (ids: ReadonlyArray<string>) => boolean) => Promise<boolean>;
}

export interface JumpState {
    canGoDown: boolean;
    canGoUp: boolean;
    /** The message being read; `undefined` above the first one. */
    currentId: string | undefined;
    /** Older messages are being read for a tap. */
    isLooking: boolean;
    isWhole: boolean;
    /** The place of `currentId`, counted from 1. */
    position: number | undefined;
    total: number;
}

const NOTHING: JumpState = { canGoDown: false, canGoUp: false, currentId: undefined, isLooking: false, isWhole: true, position: undefined, total: 0 };

/** Where `steps` messages up from `from` is among the loaded ones; `undefined` while that many are not loaded. */
export const stepsUp = (ids: ReadonlyArray<string>, from: string, steps: number): string | undefined => {
    const index = ids.indexOf(from);

    return index < steps ? undefined : ids[index - steps];
};

const isSameState = (a: JumpState, b: JumpState): boolean =>
    a.canGoDown === b.canGoDown
    && a.canGoUp === b.canGoUp
    && a.currentId === b.currentId
    && a.isLooking === b.isLooking
    && a.isWhole === b.isWhole
    && a.position === b.position
    && a.total === b.total;

export const createMessageJump = () => {
    const listeners = new Set<() => void>();
    let input: JumpInput | undefined;
    let state = NOTHING;
    // Where the last jump went: the place the next tap counts from, while the scroll there runs or the message is on screen.
    let target: { id: string; isMoving: boolean; isStarted: boolean } | undefined;
    // Steps up past the oldest loaded message, counted from it.
    let search: { from: string; steps: number } | undefined;

    const placeNow = (ids: ReadonlyArray<string>): TurnPosition => {
        const view = ids.length === 0 ? undefined : input?.list.measure();

        // Near the end of a chat the list cannot scroll a message to its top, so what is on screen after a jump is not measured anew.
        if (target !== undefined && ids.includes(target.id) && (target.isMoving || view?.isOnScreen(target.id) === true)) {
            return { id: target.id, isStartAbove: false };
        }

        return view === undefined ? { id: undefined, isStartAbove: false } : placeIn(ids, view);
    };

    const stateNow = (): JumpState => {
        const order = input?.read();

        if (order === undefined || order.ids.length === 0) {
            return NOTHING;
        }

        const { hasOlder, ids, isWhole } = order;
        const place = placeNow(ids);
        const isLooking = search !== undefined;

        return {
            canGoDown: isLooking || turnTarget(ids, place, "next") !== undefined,
            canGoUp: isLooking || hasOlder || turnTarget(ids, place, "previous") !== undefined,
            currentId: place.id,
            isLooking,
            isWhole,
            position: place.id === undefined ? undefined : ids.indexOf(place.id) + 1,
            total: ids.length,
        };
    };

    const publish = (): void => {
        const next = stateNow();

        if (isSameState(next, state)) {
            return;
        }

        state = next;

        for (const listener of listeners) {
            listener();
        }
    };

    /** Starts the scroll to the target once the list holds it. */
    const startScroll = async (): Promise<void> => {
        const going = target;

        if (input === undefined || going === undefined || going.isStarted || !input.list.has(going.id)) {
            return;
        }

        going.isStarted = true;
        await input.list.scrollTo(going.id);

        // The person scrolled, or a later tap went elsewhere: the place is not this jump's any more.
        if (target === going) {
            going.isMoving = false;
            input.list.hold(going.id);
            publish();
        }
    };

    const go = async (id: string): Promise<void> => {
        const order = input?.read();

        if (order === undefined || !order.ids.includes(id)) {
            return;
        }

        search = undefined;
        target = { id, isMoving: true, isStarted: false };
        input?.onEvent({ id, isWhole: order.isWhole, kind: "went", position: order.ids.indexOf(id) + 1, total: order.ids.length });
        publish();
        await startScroll();
    };

    /** Ends a search whose message is loaded, by going there, and one whose start is gone: another chat, or one that is locked now. */
    const endIfFound = async (): Promise<void> => {
        if (input === undefined || search === undefined) {
            return;
        }

        const { ids } = input.read();
        const found = stepsUp(ids, search.from, search.steps);

        if (found !== undefined) {
            await go(found);
        } else if (!ids.includes(search.from)) {
            search = undefined;
            publish();
        }
    };

    /** Whether nothing more has to be read. Asked before each page, so a tap or a scroll meanwhile counts. */
    const isEnough = (ids: ReadonlyArray<string>): boolean =>
        search === undefined || !ids.includes(search.from) || stepsUp(ids, search.from, search.steps) !== undefined;

    const lookUpFrom = async (from: string): Promise<void> => {
        const asking = { from, steps: 1 };

        search = asking;
        input?.onEvent({ kind: "looking" });
        publish();

        const isRead = await input?.readOlder(isEnough) === true;

        await endIfFound();

        if (input === undefined || search !== asking) {
            return;
        }

        const { hasOlder, ids } = input.read();
        const [oldest] = ids;

        // Fewer than asked for: as far up as there is.
        if (oldest !== undefined && oldest !== from) {
            await go(oldest);

            return;
        }

        search = undefined;

        if (hasOlder) {
            input.onEvent({ kind: isRead ? "notFound" : "failed" });
        } else {
            input.onEvent({ kind: "first" });
        }

        publish();
    };

    const move = async (direction: "next" | "previous"): Promise<void> => {
        if (input === undefined) {
            return;
        }

        // While older messages are read, a tap changes how far the search goes.
        if (search !== undefined) {
            search.steps += direction === "previous" ? 1 : -1;

            if (search.steps === 0) {
                search = undefined;
                publish();
            }

            return;
        }

        const { hasOlder, ids } = input.read();
        const [oldest] = ids;
        const next = turnTarget(ids, placeNow(ids), direction);

        if (next !== undefined) {
            await go(next);
        } else if (direction === "previous" && hasOlder && oldest !== undefined) {
            await lookUpFrom(oldest);
        }
    };

    return {
        getState: (): JumpState => state,
        go,

        /** Whether a jump is on its way: its place is not yet the list's. */
        isMoving: (): boolean => target?.isMoving === true,

        /** Ends the jump, its search and its hold: the person scrolled, or the list goes to its end. */
        letGo: (): void => {
            target = undefined;
            search = undefined;
            publish();
        },
        move,

        /** The list moved, by whatever. */
        scrolled: publish,
        subscribe: (listener: () => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },

        /** After each render: the rows and the handlers as they are now. */
        update: async (next: JumpInput): Promise<void> => {
            input = next;

            // A message that is gone, or has the server's id by now, is no place to count from.
            if (target !== undefined && !next.read().ids.includes(target.id)) {
                target = undefined;
            }

            publish();
            await startScroll();
            await endIfFound();
        },
    };
};

export type MessageJump = ReturnType<typeof createMessageJump>;
