import type { LegendListRef } from "@legendapp/list/react-native";
import type { RefObject } from "react";
import { useEffect, useRef, useState } from "react";

import { settleQuietly } from "@/offline/quietly";

import type { ChatHistory } from "../chat-history";
import { hasOlder } from "../chat-history";
import type { ShownRow } from "../chunk-batcher";
import { isScrolledToEnd, JUMP_CONTROLS_ROOM } from "../scroll-to-latest";
import { useIsMotionReduced } from "../use-is-motion-reduced";
import type { ListView, MessageJump } from "./message-jump";
import { createMessageJump } from "./message-jump";
import { ownRowsOf, previewOf } from "./own-messages";
import { jumpEventText, ownMessagesText } from "./text";

/** The last known geometry of the list. */
interface Metrics {
    contentHeight: number;
    layoutHeight: number;
    offsetY: number;
}

const viewOf = (list: LegendListRef, metrics: Metrics): ListView => {
    const { indexByKey, scrollLength, sizeAtIndex } = list.getState();
    // Read, not held: how far the list is scrolled past the start of a row.
    const topOf = (id: string): number | undefined => {
        const place = list.anchorVisibleContent({ hold: false, key: id });

        return place === undefined ? undefined : -place.offset;
    };

    return {
        height: scrollLength,
        isAtEnd: isScrolledToEnd(metrics),
        isOnScreen: (id) => {
            const top = topOf(id);
            const index = indexByKey(id);

            return top !== undefined && index !== undefined && top < scrollLength && top + (sizeAtIndex(index) ?? 0) > 0;
        },
        topOf,
    };
};

interface MessageListInput {
    announce: (message: string) => void;
    /** Reads older rows until these are enough (`fillHistory`); answers `false` when it was stopped or could not read. */
    fill: (isDone: (history: ChatHistory<ShownRow>) => boolean) => Promise<boolean>;
    readHistory: () => ChatHistory<ShownRow>;
    /** The rows as shown, with the person's own masked words in them. */
    rows: ReadonlyArray<ShownRow>;
}

interface ScrollEvent {
    nativeEvent: { contentOffset: { y: number }; contentSize: { height: number }; layoutMeasurement: { height: number } };
}

export interface MessageList {
    /** Whether the list is high enough to have the controls over it: not in landscape with the keyboard up. */
    hasRoom: boolean;
    /** Whether the list shows its last message. */
    isAtEnd: boolean;
    jump: MessageJump;
    listRef: RefObject<LegendListRef | null>;
    onContentSizeChange: (width: number, height: number) => void;
    /** The layout of the room the list has. */
    onRoomLayout: (event: { nativeEvent: { layout: { height: number } } }) => void;
    onScroll: (event: ScrollEvent) => void;
    /** Scrolls to the end. Asked for by the person, it moves as they set motion and is announced. */
    toEnd: (options?: { isAsked?: boolean }) => void;
}

/**
 * The scroll of a chat's messages: whether its end is on screen, which it keeps when the room changes, and the jumps between the person's own
 * messages. A jump re-renders only what follows it (`JumpControls`), never the screen.
 */
export const useMessageList = ({ announce, fill, readHistory, rows }: MessageListInput): MessageList => {
    const listRef = useRef<LegendListRef>(null);
    const metrics = useRef<Metrics>({ contentHeight: 0, layoutHeight: 0, offsetY: 0 });
    const [isAtEnd, setIsAtEnd] = useState(true);
    const [hasRoom, setHasRoom] = useState(true);
    const [jump] = useState(createMessageJump);
    const isMotionReduced = useIsMotionReduced();

    // After every render: the rows, their heights and the handlers can all have changed with it.
    useEffect(() => {
        settleQuietly(
            jump.update({
                list: {
                    has: (id) => listRef.current?.getState().indexByKey(id) !== undefined,
                    hold: (id) => {
                        listRef.current?.anchorVisibleContent({ key: id });
                    },
                    measure: () => {
                        const { current } = listRef;

                        return current === null ? undefined : viewOf(current, metrics.current);
                    },
                    // The start of the message at the top of the view, also for the last row, which the list would put at the bottom.
                    scrollTo: async (id) => await listRef.current?.scrollToKey({ animated: !isMotionReduced, key: id, viewPosition: 0 }),
                },
                onEvent: (event) => {
                    announce(
                        jumpEventText(event, (id) => {
                            // A message just read may not be shown yet.
                            const row = ownRowsOf([...rows, ...readHistory().rows]).find((candidate) => candidate.id === id);

                            return row === undefined ? "" : previewOf(row);
                        }),
                    );
                },
                read: () => {
                    const history = readHistory();

                    // Saved rows, and a chat with a hole in what is loaded, do not say how much is missing (`olderCursor`).
                    return {
                        hasOlder: hasOlder(history),
                        ids: ownRowsOf(history.rows).map(({ id }) => id),
                        isWhole: history.olderCursor === null && history.gap === undefined,
                    };
                },
                readOlder: async (isEnough) => await fill((history) => isEnough(ownRowsOf(history.rows).map(({ id }) => id))),
            }),
        );
    });

    // The end is looked at again whenever any of the geometry changes, not only on a scroll.
    const measured = (change: Partial<Metrics>): void => {
        metrics.current = { ...metrics.current, ...change };
        setIsAtEnd(isScrolledToEnd(metrics.current));
    };

    const toEnd = ({ isAsked = false } = {}): void => {
        jump.letGo();
        settleQuietly(listRef.current?.scrollToEnd({ animated: isAsked && !isMotionReduced }));

        if (isAsked) {
            announce(ownMessagesText().wentToLatest);
        }
    };

    return {
        hasRoom,
        isAtEnd,
        jump,
        listRef,
        onContentSizeChange: (_width, height) => {
            measured({ contentHeight: height });
        },
        onRoomLayout: ({ nativeEvent }) => {
            const { contentHeight, layoutHeight } = metrics.current;
            const { height } = nativeEvent.layout;
            // Without content there is no end to stay at, and a jump that has just left the end is on its way elsewhere.
            const wasAtEnd = contentHeight > 0 && layoutHeight > 0 && isScrolledToEnd(metrics.current) && !jump.isMoving();

            // The message box opening with the keyboard, or closing, changes this room: a list that was at its end stays there. Its offset
            // is set to the end it is moving to, so a second change right behind the first (box, then keyboard) still counts as at the end.
            if (wasAtEnd && height !== layoutHeight) {
                toEnd();
                metrics.current = { ...metrics.current, offsetY: Math.max(0, contentHeight - height) };
            }

            measured({ layoutHeight: height });
            setHasRoom(height >= JUMP_CONTROLS_ROOM);
        },
        onScroll: ({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
            measured({ contentHeight: contentSize.height, layoutHeight: layoutMeasurement.height, offsetY: contentOffset.y });
            jump.scrolled();
        },
        toEnd,
    };
};
