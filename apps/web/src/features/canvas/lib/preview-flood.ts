/**
 * Limits on the messages a preview page sends. Every one is handled on the app's own thread, so a page that posts in a loop would hold up
 * the app and its Stop button, though it still answers the pings that look for a stuck page (`preview-watch.ts`).
 */

/** Messages one frame may have handled per second; more are dropped unread. */
export const MESSAGES_PER_SECOND = 100;
/** Messages per second that no page sends by accident: the page is stopped. */
export const FLOOD_PER_SECOND = 2000;
/** Times a frame may ask for its document within `RENDER_WINDOW_MS`: once, and again each time the page loads itself anew. */
const RENDERS_PER_WINDOW = 5;
const RENDER_WINDOW_MS = 10_000;

/** Whether a frame may have its document again at `now`: a page can restart itself for as long as it is open, but not without a pause. */
export const createRenderGate = () => {
    let asked: number[] = [];

    return (now: number): boolean => {
        asked = asked.filter((at) => now - at < RENDER_WINDOW_MS);

        if (asked.length >= RENDERS_PER_WINDOW) {
            return false;
        }

        asked.push(now);

        return true;
    };
};

/** Counts one frame's messages: whether to read this one, to drop it, or to stop the page. `now` is the app's clock in milliseconds. */
export const createFloodGate = () => {
    let count = 0;
    let frame: number | undefined;
    let startedAt = 0;

    return (frameKey: number, now: number): "drop" | "flood" | "ok" => {
        if (frame !== frameKey || now - startedAt >= 1000) {
            count = 0;
            frame = frameKey;
            startedAt = now;
        }

        count += 1;

        if (count > FLOOD_PER_SECOND) {
            return "flood";
        }

        return count > MESSAGES_PER_SECOND ? "drop" : "ok";
    };
};
