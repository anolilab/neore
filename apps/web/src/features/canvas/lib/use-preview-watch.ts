import type { RefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { PREVIEW_MESSAGE_SOURCE } from "./preview-srcdoc";
import type { PreviewPingMessage } from "./preview-watch";
import { createPreviewWatch, parsePong, PING_INTERVAL_MS } from "./preview-watch";

interface PreviewWatchOptions {
    /** The frame on screen, once its shell has loaded; `undefined` while there is none to watch. */
    frameKey: number | undefined;
    framesRef: RefObject<ReadonlyMap<number, HTMLIFrameElement>>;
    onStuck: () => void;
}

interface PreviewWatchState {
    /** Whether the page on screen owes an answer right now. */
    isLate: () => boolean;
    /** Whether the page on screen has been slow to answer for a while. */
    isSlow: boolean;
    /** Takes a frame's message when it is an answer to a ping. */
    onAnswer: (frameKey: number, data: unknown) => boolean;
}

/** Pings the page on screen while the app is in front, and says when it is slow or, through `onStuck`, no longer answers. */
export const usePreviewWatch = ({ frameKey, framesRef, onStuck }: PreviewWatchOptions): PreviewWatchState => {
    const [slowKey, setSlowKey] = useState<number | undefined>(undefined);
    const watchRef = useRef({ frameKey, watch: createPreviewWatch() });
    const onStuckRef = useRef(onStuck);

    useEffect(() => {
        onStuckRef.current = onStuck;
    }, [onStuck]);

    useEffect(() => {
        if (frameKey === undefined) {
            return undefined;
        }

        const watch = createPreviewWatch();

        watchRef.current = { frameKey, watch };

        const timer = setInterval(() => {
            // In the background a browser slows the page's thread as well as this timer.
            if (document.visibilityState !== "visible") {
                watch.restart();

                return;
            }

            const { health, ping } = watch.tick(performance.now());

            setSlowKey(health === "ok" ? undefined : frameKey);

            if (health === "stuck") {
                onStuckRef.current();
            }

            const message: PreviewPingMessage = { id: ping, source: PREVIEW_MESSAGE_SOURCE, type: "ping" };

            // "*" because an opaque origin cannot be named as a target; the payload is a number.
            framesRef.current.get(frameKey)?.contentWindow?.postMessage(message, "*");
        }, PING_INTERVAL_MS);

        return () => {
            clearInterval(timer);
            watch.restart();
        };
    }, [frameKey, framesRef]);

    const onAnswer = useCallback((from: number, data: unknown): boolean => {
        const id = parsePong(data);

        if (id === undefined) {
            return false;
        }

        if (from === watchRef.current.frameKey) {
            watchRef.current.watch.answered(id, performance.now());
        }

        return true;
    }, []);

    const isLate = useCallback(() => watchRef.current.watch.isLate(performance.now()), []);

    return { isLate, isSlow: slowKey !== undefined && slowKey === frameKey, onAnswer };
};
