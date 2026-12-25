/**
 * Notices a preview page that keeps its thread busy: an endless loop, or work that never lets up. The app pings the frame on screen and
 * the bridge in the page answers (`preview-srcdoc.ts`). A page that answers late for a while is reported as slow, so the person can stop
 * it; one that does not answer at all is stopped.
 *
 * This works where the frame has a process of its own, which Chromium (the desktop app included) gives a sandboxed frame. In a browser
 * that runs it on the app's own thread an endless loop blocks this code too, and the browser's own "page is slowing down" message is
 * what is left.
 */

import { PREVIEW_MESSAGE_SOURCE } from "./preview-srcdoc";

export const PING_INTERVAL_MS = 1000;
/** An answer later than this is a slow one. */
export const SLOW_ANSWER_MS = 500;
/** Slow answers in a row before the page counts as slow. */
export const SLOW_PINGS = 4;
/** Pings without any answer before the page counts as stuck: long enough for a page that compiles or lays out a lot at its start. */
export const STUCK_PINGS = 12;

export type PreviewHealth = "ok" | "slow" | "stuck";

export interface PreviewPingMessage {
    id: number;
    source: typeof PREVIEW_MESSAGE_SOURCE;
    type: "ping";
}

/** The ping an answer is for, or `undefined` when the message is no answer. */
export const parsePong = (data: unknown): number | undefined => {
    if (typeof data !== "object" || data === null) {
        return undefined;
    }

    const candidate = data as { id?: unknown; source?: unknown; type?: unknown };

    return candidate.source === PREVIEW_MESSAGE_SOURCE && candidate.type === "pong" && typeof candidate.id === "number" ? candidate.id : undefined;
};

export interface PreviewWatch {
    /** An answer to ping `id` arrived at `now`. */
    answered: (id: number, now: number) => void;
    /** Whether an answer is late at `now`: the page may be stuck, so nothing should wait for it. */
    isLate: (now: number) => boolean;
    /** Forgets what is still open: after the app itself was asleep or in the background, late answers say nothing about the page. */
    restart: () => void;
    /** The next ping, to send at `now`, and what the answers so far say about the page. */
    tick: (now: number) => { health: PreviewHealth; ping: number };
}

/** Times are the app's own clock: the page's word is not taken for how long it needed. */
export const createPreviewWatch = (): PreviewWatch => {
    let nextId = 1;
    /** When each unanswered ping was sent. */
    let open = new Map<number, number>();
    let lastTick: number | undefined;
    let slow = 0;

    const restart = (): void => {
        open = new Map();
        slow = 0;
        lastTick = undefined;
    };

    return {
        answered: (id, now) => {
            const sentAt = open.get(id);

            // Never sent, answered already, or from before a restart.
            if (sentAt === undefined) {
                return;
            }

            // Messages keep their order, so an earlier ping without an answer never reached the page: it was still being written.
            open = new Map([...open].filter(([openId]) => openId > id));
            slow = now - sentAt > SLOW_ANSWER_MS ? slow + 1 : 0;
        },
        isLate: (now) => now - Math.min(...open.values()) > SLOW_ANSWER_MS,
        restart,
        tick: (now) => {
            // The app's own timer was held up (sleep, a throttled tab, work of its own): the page could not have answered either.
            if (lastTick !== undefined && now - lastTick > PING_INTERVAL_MS * 3) {
                restart();
            }

            lastTick = now;

            const waiting = [...open.values()].filter((sentAt) => now - sentAt > SLOW_ANSWER_MS).length;
            const ping = nextId;

            nextId += 1;
            open.set(ping, now);

            if (waiting >= STUCK_PINGS) {
                return { health: "stuck", ping };
            }

            return { health: slow + waiting >= SLOW_PINGS ? "slow" : "ok", ping };
        },
    };
};
