"use client";

import { createContext, use, useEffect, useEffectEvent } from "react";

/** What a part of the page that opens and closes does to make room for itself: open. Provided by the part, read by the panel inside it. */
export const PartRoomContext = createContext<(() => void) | null>(null);

/**
 * A panel inside a closed part calls this with whether it has a result or an error to show: the part opens when that becomes true, so
 * the outcome of a write is never left behind a closed door. The person can close it again.
 */
export const useMakeRoomFor = (needsRoom: boolean): void => {
    const room = use(PartRoomContext);
    const open = useEffectEvent(() => room?.());

    useEffect(() => {
        if (needsRoom) {
            open();
        }
    }, [needsRoom]);
};
