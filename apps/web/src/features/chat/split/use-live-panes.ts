import type { RefObject } from "react";
import { useEffect, useState } from "react";

/** How many chats stay mounted at once: what a wide window shows, so scrolling back to a pane does not load it again. */
const LIVE_PANES = 4;

/** How long the strip has to rest before the mounted chats change, so that scrolling past a pane does not mount it. */
const SETTLE_MS = 150;

/** `inView` first, then the panes seen most recently, as many as may stay mounted. A pane in view is never left out. */
export const nextLivePanes = (previous: ReadonlyArray<string>, inView: ReadonlyArray<string>, open: ReadonlyArray<string>): string[] =>
    [...inView, ...previous.filter((id) => open.includes(id) && !inView.includes(id))].slice(0, Math.max(LIVE_PANES, inView.length));

/**
 * The chats of a strip of panes that are mounted: those in view, the last ones that were, and the focused one. A pane out of view shows
 * its tabs only, as a background tab does: every mounted chat holds live subscriptions, and one socket has room for few (32).
 *
 * `isBusy` names a chat that has to stay mounted whatever is in view. Not enabled (few panes), every chat is mounted; what is in view is
 * followed all the same, so that a pane more does not unmount the chats on screen. `layoutKey` changes when the panes are drawn anew, so the
 * new elements are watched.
 */
export const useLivePanes = (
    container: RefObject<HTMLElement | null>,
    threadIds: ReadonlyArray<string>,
    { focused, isBusy, isEnabled, layoutKey }: { focused: string | undefined; isBusy: (threadId: string) => boolean; isEnabled: boolean; layoutKey: string },
): ((threadId: string) => boolean) => {
    const [live, setLive] = useState<ReadonlyArray<string>>([]);
    const idKey = threadIds.join(" ");
    const isWatching = threadIds.length > 1 && typeof IntersectionObserver !== "undefined";

    useEffect(() => {
        if (!isWatching) {
            return undefined;
        }

        const open = idKey.split(" ");
        const inView = new Set<string>();
        let settled: ReturnType<typeof setTimeout> | undefined;
        let hasReported = false;
        const report = () => {
            hasReported = true;
            setLive((previous) => nextLivePanes(previous, [...inView], open));
        };
        const observer = new IntersectionObserver((entries) => {
            for (const { isIntersecting, target } of entries) {
                const id = (target as HTMLElement).dataset.paneThreadId as string;

                if (isIntersecting) {
                    inView.add(id);
                } else {
                    inView.delete(id);
                }
            }

            clearTimeout(settled);

            // The first report is what the strip shows as it is drawn: nothing scrolls yet.
            if (hasReported) {
                settled = setTimeout(report, SETTLE_MS);
            } else {
                report();
            }
        });

        const panes = container.current?.querySelectorAll("[data-pane-thread-id]") ?? [];

        for (const pane of panes) {
            observer.observe(pane);
        }

        return () => {
            clearTimeout(settled);
            observer.disconnect();
        };
    }, [container, idKey, isWatching, layoutKey]);

    return (threadId) => !isEnabled || !isWatching || threadId === focused || live.includes(threadId) || isBusy(threadId);
};
