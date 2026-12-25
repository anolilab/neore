/**
 * The reply an HTML answer page can send back: text for the thread's composer, which the person reads and sends. The page is
 * untrusted, so the host takes a reply only from the preview frame on screen, only of the exact shape below, with the text cut
 * down to plain characters, a few per frame, and only while the person has just acted on the page.
 */

import { stripHiddenText } from "@neore/ai/utils";

import { PREVIEW_MESSAGE_SOURCE } from "./preview-srcdoc";

/** Longest reply text accepted; a longer one is refused whole, not cut. */
export const PREVIEW_REPLY_MAX_LENGTH = 2000;

/** Replies one frame may queue; the next ones are dropped. */
export const PREVIEW_REPLY_MAX_PER_FRAME = 5;

export interface PreviewReplyMessage {
    source: typeof PREVIEW_MESSAGE_SOURCE;
    text: string;
    type: "reply";
}

const TAB = 9;
const NEWLINE = 10;
const SPACE = 32;
const DELETE = 127;
const LAST_C1_CONTROL = 159;

/** Newlines and tabs stay; every other control character (C0, DEL, C1) goes. */
export const stripControlCharacters = (text: string): string =>
    [...text]
        .filter((character) => {
            const code = character.codePointAt(0) ?? 0;

            return code === TAB || code === NEWLINE || (code >= SPACE && code !== DELETE && !(code > DELETE && code <= LAST_C1_CONTROL));
        })
        .join("");

/** The reply text of a `message` payload, or `undefined` when it is not a well-formed reply or has nothing to say. */
export const parsePreviewReply = (data: unknown): string | undefined => {
    if (typeof data !== "object" || data === null) {
        return undefined;
    }

    const candidate = data as { source?: unknown; text?: unknown; type?: unknown };

    if (candidate.source !== PREVIEW_MESSAGE_SOURCE || candidate.type !== "reply" || typeof candidate.text !== "string") {
        return undefined;
    }

    if (candidate.text.length > PREVIEW_REPLY_MAX_LENGTH) {
        return undefined;
    }

    // The composer drops hidden characters (zero-width ones among them): a reply of nothing else says nothing and costs no quota.
    const { text } = stripHiddenText(stripControlCharacters(candidate.text));

    return text.trim() === "" ? undefined : text;
};

/** Counts the replies each frame queued, so one page cannot flood the composer. */
export const createReplyGate = (limit: number = PREVIEW_REPLY_MAX_PER_FRAME) => {
    const counts = new Map<number, number>();

    return (frameKey: number): boolean => {
        const count = counts.get(frameKey) ?? 0;

        if (count >= limit) {
            return false;
        }

        counts.set(frameKey, count + 1);

        return true;
    };
};

/**
 * The text to put in the composer for a message from the frame `frameKey`, or `undefined` when it is refused: not a reply, not
 * from the frame on screen (a frame still loading behind it, or one already replaced, is not what the person is using), over the frame's limit, or sent with no recent action by the person.
 */
export const acceptPreviewReply = ({
    data,
    frameKey,
    gate,
    hasRecentUserAction,
    visibleKey,
}: {
    data: unknown;
    frameKey: number;
    gate: (frameKey: number) => boolean;
    hasRecentUserAction: boolean;
    visibleKey: number;
}): string | undefined => {
    if (frameKey !== visibleKey || !hasRecentUserAction) {
        return undefined;
    }

    const text = parsePreviewReply(data);

    return text !== undefined && gate(frameKey) ? text : undefined;
};

/**
 * Whether the person has just clicked or pressed a key somewhere in the app. A browser without the API cannot say, so the
 * cap alone limits what a page sends. It does not say WHERE the action was: `isFrameFocused` does.
 */
export const hasRecentUserAction = (): boolean => {
    const activation = (globalThis.navigator as { userActivation?: { isActive: boolean } } | undefined)?.userActivation;

    return activation?.isActive ?? true;
};

/**
 * Whether the preview frame holds the keyboard focus. A click or key press inside a frame puts the focus there; one elsewhere in
 * the app does not, and a frame still loading behind the visible one is never focused.
 */
export const isFrameFocused = (frame: Element | undefined): boolean => frame !== undefined && globalThis.document.activeElement === frame;

/** How long the browser counts a key press as the person's action (Chromium: 5 seconds). */
const ACTIVATION_MS = 5000;

/**
 * What `<iframe allow>` takes from the page, where the browser knows it (Chromium): moving the focus with script, and the finer timers and
 * shared memory a document with an isolation policy of its own could have.
 */
export const FRAME_POLICY = "focus-without-user-activation 'none'; cross-origin-isolated 'none'";

/** Whether the browser keeps the page from moving the focus. */
const blocksFocusStealing = (): boolean => {
    const policy = (globalThis.document as { featurePolicy?: { features?: () => ReadonlyArray<string> } }).featurePolicy;

    return policy?.features?.().includes("focus-without-user-activation") ?? false;
};

/**
 * Notes when the person last typed in the app itself. Elsewhere than in Chromium a page can take the focus with script while they type,
 * and then looks as if it was used (`isFrameFocused`, `hasRecentUserAction`): a reply is refused while their last key press in the app
 * still counts as an action. Tab is no such press, as it is how the keyboard gets into the page.
 */
export const watchAppTyping = (): { isTyping: () => boolean; stop: () => void } => {
    const controller = new AbortController();
    let typedAt = -Infinity;

    globalThis.addEventListener(
        "keydown",
        (event) => {
            typedAt = event.key === "Tab" ? -Infinity : performance.now();
        },
        { capture: true, passive: true, signal: controller.signal },
    );

    return {
        isTyping: () => !blocksFocusStealing() && performance.now() - typedAt < ACTIVATION_MS,
        stop: () => controller.abort(),
    };
};

/** How long after a reply a repeated Enter key is held back from the composer that just took the focus. */
export const HELD_ENTER_GUARD_MS = 10_000;

/**
 * A reply moves the focus to the composer. If the person is holding Enter on a control of the page, the key's repeats would land
 * there and send the draft, so repeats of Enter are stopped before they reach it until the key is let go or `HELD_ENTER_GUARD_MS`
 * has passed.
 */
export const guardHeldEnter = (): void => {
    const guard = new AbortController();
    const release = (): void => {
        guard.abort();
    };
    // Letting go of another key (Shift, say) does not end the hold: the repeats of Enter go on.
    const releaseOnEnter = (event: KeyboardEvent): void => {
        if (event.key === "Enter") {
            release();
        }
    };
    const stopRepeat = (event: KeyboardEvent): void => {
        if (event.key !== "Enter") {
            return;
        }

        if (!event.repeat) {
            // A new press of Enter: the hold the guard was for is over, and the repeats of this one are the person's.
            release();

            return;
        }

        event.stopImmediatePropagation();
        event.preventDefault();
    };

    globalThis.addEventListener("keydown", stopRepeat, { capture: true, signal: guard.signal });
    globalThis.addEventListener("keyup", releaseOnEnter, { capture: true, signal: guard.signal });
    setTimeout(release, HELD_ENTER_GUARD_MS);
};
