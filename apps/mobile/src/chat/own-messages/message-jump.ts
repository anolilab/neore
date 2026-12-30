/**
 * The jumps between a person's own messages in an open chat, without React or the native list: where the reader is, which message a tap goes
 * to, and what happens while a scroll runs or older messages are still being read. One object per screen (`use-message-jump.ts` feeds it).
 *
 * - A tap counts from where the last tap went, not from where the list has got to, so two quick taps move two messages.
 * - "Up" at the oldest loaded message reads older ones, a page at a time, until enough of the person's own are there, and goes on.
 * - The person's own scroll ends all of it: the running scroll, the steps still wanted, and the place the jump held.
 */
import type { TurnPosition } from "@neore/chat-ui/utils/turn-target";
import { turnTarget } from "@neore/chat-ui/utils/turn-target";

/** The line that decides which message is being read, as a share of the view's height: the web's own (`minimap-active.ts`). */
const READING_LINE_RATIO = 0.5;

/** A message this little above the view's edge still counts as at its start: a scroll lands on whole pixels. */
const EDGE = 8;

/** Older pages one tap reads at most. A tap that found none of the person's messages in them says so; the next one goes on. */
export const MAX_OLDER_PAGES = 10;

/** The list as it is scrolled now. */
export interface ListView {
    height: number;
    isOnScreen: (id: string) => boolean;
    /** Where a message starts, in points below the top of the view (negative above it); `undefined` for one the list does not hold yet. */
    topOf: (id: string) => number | undefined;
}

export interface JumpList {
    /** Whether the list holds this message: one just read is there only after the next render. */
    has: (id: string) => boolean;
    /** Keeps a message where it is on screen while heights around it change, until the person scrolls. */
    hold: (id: string) => void;
    measure: () => ListView | undefined;
    /** Settles once the scroll has ended, also when another one took its place. */
    scrollTo: (id: string) => Promise<void>;
    scrollToEnd: () => void;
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
export type JumpEvent = { kind: "end" | "failed" | "first" | "looking" | "notFound" } | { id: string; isWhole: boolean; kind: "went"; position: number; total: number };

export interface JumpInput {
    /** An older page is being read, by this jump or by the screen. */
    isReadingOlder: boolean;
    list: JumpList;
    onEvent: (event: JumpEvent) => void;
    /** The messages as they are now, which can be ahead of what is rendered. */
    read: () => OwnOrder;
    /** Reads one older page; `false` when it could not be shown. */
    readOlder: () => Promise<boolean>;
}

export interface JumpState {
    canGoDown: boolean;
    canGoUp: boolean;
    /** Older messages are being read for a tap. */
    isLooking: boolean;
    isWhole: boolean;
    /** The message being read, counted from 1; `undefined` above the first one. */
    position: number | undefined;
    total: number;
}

const NOTHING: JumpState = { canGoDown: false, canGoUp: false, isLooking: false, isWhole: true, position: undefined, total: 0 };

/** The person's message being read: the last one that starts above the reading line. */
export const placeIn = (ids: ReadonlyArray<string>, view: ListView): TurnPosition => {
    const isReached = (id: string): boolean => {
        const top = view.topOf(id);

        return top !== undefined && top <= view.height * READING_LINE_RATIO;
    };
    const id = ids.findLast((candidate) => isReached(candidate));

    return { id, isStartAbove: id !== undefined && (view.topOf(id) ?? 0) < -EDGE };
};

/** Where `steps` messages up from `from` is among the loaded ones; `undefined` while that many are not loaded. */
export const stepsUp = (ids: ReadonlyArray<string>, from: string, steps: number): string | undefined => {
    const index = ids.indexOf(from);

    return index < steps ? undefined : ids[index - steps];
};

const isSameState = (a: JumpState, b: JumpState): boolean =>
    a.canGoDown === b.canGoDown && a.canGoUp === b.canGoUp && a.isLooking === b.isLooking && a.isWhole === b.isWhole && a.position === b.position && a.total === b.total;

/** Steps up past the oldest loaded message, counted from it. */
interface Search {
    from: string;
    pages: number;
    steps: number;
}

export const createMessageJump = () => {
    const listeners = new Set<() => void>();
    let input: JumpInput | undefined;
    let state = NOTHING;
    // Where the last jump went: the place the next tap counts from, while the scroll there runs or the message is on screen.
    let target: { id: string; isMoving: boolean; isStarted: boolean } | undefined;
    let search: Search | undefined;
    let isReadingPage = false;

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

    const letGo = (): void => {
        target = undefined;
        search = undefined;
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

    /** Ends a search that got no further: at the oldest of the person's messages it found, or with a word about why nothing moved. */
    const settleSearch = async ({ from }: Search, kind: "failed" | "first" | "notFound"): Promise<void> => {
        const [oldest] = input?.read().ids ?? [];

        search = undefined;

        if (oldest !== undefined && oldest !== from) {
            await go(oldest);

            return;
        }

        input?.onEvent({ kind });
        publish();
    };

    /** Goes on with a search: to its message when it is loaded, else with the next older page. */
    const advance = async (): Promise<void> => {
        const asking = search;

        if (input === undefined || asking === undefined) {
            return;
        }

        const { hasOlder, ids } = input.read();
        const found = stepsUp(ids, asking.from, asking.steps);

        if (found !== undefined) {
            await go(found);

            return;
        }

        // The message it counts from is gone: another chat, or one that is locked now.
        if (!ids.includes(asking.from)) {
            search = undefined;
            publish();

            return;
        }

        // The read that runs ends with a call of its own: below, or `update`.
        if (isReadingPage || input.isReadingOlder) {
            return;
        }

        if (!hasOlder || asking.pages >= MAX_OLDER_PAGES) {
            await settleSearch(asking, hasOlder ? "notFound" : "first");

            return;
        }

        asking.pages += 1;
        isReadingPage = true;

        const isRead = await input.readOlder();

        isReadingPage = false;

        // A search begun meanwhile (the person scrolled, then tapped again) goes on with what this read brought.
        await (isRead || search !== asking ? advance() : settleSearch(asking, "failed"));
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
            search = { from: oldest, pages: 0, steps: 1 };
            input.onEvent({ kind: "looking" });
            publish();
            await advance();
        }
    };

    return {
        getState: (): JumpState => state,
        go,

        /** Whether a jump is on its way: its place is not yet the list's. */
        isMoving: (): boolean => target?.isMoving === true,
        move,

        /** The person moved the list with their own hand. */
        readerScrolled: (): void => {
            letGo();
            publish();
        },

        /** The list moved, by whatever. */
        scrolled: publish,
        subscribe: (listener: () => void): () => void => {
            listeners.add(listener);

            return () => {
                listeners.delete(listener);
            };
        },
        toEnd: (): void => {
            letGo();
            input?.list.scrollToEnd();
            input?.onEvent({ kind: "end" });
            publish();
        },

        /** After each render: the rows, the reads and the handlers as they are now. */
        update: async (next: JumpInput): Promise<void> => {
            input = next;

            // A message that is gone, or has the server's id by now, is no place to count from.
            if (target !== undefined && !next.read().ids.includes(target.id)) {
                target = undefined;
            }

            publish();
            await startScroll();
            await advance();
        },
    };
};

export type MessageJump = ReturnType<typeof createMessageJump>;
