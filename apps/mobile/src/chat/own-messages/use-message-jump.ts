import type { LegendListRef } from "@legendapp/list/react-native";
import type { RefObject } from "react";
import { useEffect, useState } from "react";

import { settleQuietly } from "@/offline/quietly";

import type { ChatHistory } from "../chat-history";
import { hasOlder } from "../chat-history";
import type { ShownRow } from "../chunk-batcher";
import { useIsMotionReduced } from "../use-is-motion-reduced";
import type { JumpList, ListView, MessageJump } from "./message-jump";
import { createMessageJump } from "./message-jump";
import { ownIdsOf, previewOf } from "./own-messages";
import { jumpEventText } from "./text";

type ListRef = Pick<LegendListRef, "anchorVisibleContent" | "getState" | "scrollToEnd" | "scrollToKey">;

/** Measured from the first row, which the list places also while only its header or a long footer is on screen. */
const viewOf = (list: ListRef): ListView | undefined => {
    const state = list.getState();
    const [first] = state.data as ReadonlyArray<ShownRow>;
    const anchor = first === undefined ? undefined : list.anchorVisibleContent({ hold: false, key: first.id });
    const firstTop = first === undefined ? undefined : state.positionByKey(first.id);

    if (anchor === undefined || firstTop === undefined) {
        return undefined;
    }

    const viewTop = firstTop + anchor.offset;
    const height = state.scrollLength;
    const topOf = (id: string): number | undefined => {
        const position = state.positionByKey(id);

        return position === undefined ? undefined : position - viewTop;
    };

    return {
        height,
        isOnScreen: (id) => {
            const top = topOf(id);
            const index = state.indexByKey(id);

            return top !== undefined && index !== undefined && top < height && top + (state.sizeAtIndex(index) ?? 0) > 0;
        },
        topOf,
    };
};

const jumpListOf = (listRef: RefObject<ListRef | null>, isMotionReduced: boolean): JumpList => {
    return {
        has: (id) => listRef.current?.getState().indexByKey(id) !== undefined,
        hold: (id) => {
            listRef.current?.anchorVisibleContent({ key: id });
        },
        measure: () => {
            const list = listRef.current;

            return list === null ? undefined : viewOf(list);
        },
        // The start of the message at the top of the view, also for the last row, which the list would put at the bottom.
        scrollTo: async (id) => await listRef.current?.scrollToKey({ animated: !isMotionReduced, key: id, viewPosition: 0 }),
        scrollToEnd: () => settleQuietly(listRef.current?.scrollToEnd({ animated: !isMotionReduced })),
    };
};

interface MessageJumpInput {
    announce: (message: string) => void;
    isLoadingOlder: boolean;
    listRef: RefObject<ListRef | null>;
    /** Reads one older page; `false` when it could not be shown. */
    loadOlder: () => Promise<boolean>;
    readHistory: () => ChatHistory<ShownRow>;
}

/** The jumps of one chat screen, kept up to date with its rows. They re-render only what follows them (`JumpControls`), never the screen. */
export const useMessageJump = ({ announce, isLoadingOlder, listRef, loadOlder, readHistory }: MessageJumpInput): MessageJump => {
    const [jump] = useState(createMessageJump);
    const isMotionReduced = useIsMotionReduced();

    // After every render: the rows, their heights and the handlers can all have changed with it.
    useEffect(() => {
        settleQuietly(
            jump.update({
                isReadingOlder: isLoadingOlder,
                list: jumpListOf(listRef, isMotionReduced),
                onEvent: (event) => {
                    announce(
                        jumpEventText(event, (id) => {
                            const row = readHistory().rows.find((candidate) => candidate.id === id);

                            return row === undefined ? "" : previewOf(row);
                        }),
                    );
                },
                read: () => {
                    const history = readHistory();

                    // Saved rows, and a chat with a hole in what is loaded, do not say how much is missing (`olderCursor`).
                    return { hasOlder: hasOlder(history), ids: ownIdsOf(history.rows), isWhole: history.olderCursor === null && history.gap === undefined };
                },
                readOlder: loadOlder,
            }),
        );
    });

    return jump;
};
