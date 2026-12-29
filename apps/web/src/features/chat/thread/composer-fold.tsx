"use client";

import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";

/** How far the reader scrolls before the message box makes room: a nudge of the wheel is not reading. */
const FOLD_AFTER_PX = 24;

/** Nearer to the end than this the box is open: the reader is done and may answer. Matches the viewport's own "at the end". */
const END_PX = 50;

/** How long after the reader's own wheel, touch or key a scroll counts as theirs. */
const READER_MS = 1000;

/** The keys that page through a chat. With a modifier they are a shortcut, and a jump is not reading. */
const PAGING_KEYS: ReadonlySet<string> = new Set([" ", "ArrowDown", "ArrowUp", "End", "Home", "PageDown", "PageUp"]);

/** How long the parts of the box take to open or fold (`FoldAway`), and a frame more, on a machine that draws every frame in time. */
const FOLD_MS = 220;

/** The message field of either box: the cloud chat's editor, or the text field of an agent on the person's computer. */
const MESSAGE_FIELD = '[data-focus-area="composer"]';

/**
 * What keeps the box open, and opens it when it appears: a part that says so (a draft, a file, a recording, an edit), a request that
 * waits for an answer, an open menu.
 */
const KEEPS_OPEN = "[data-keeps-open], [data-request-card], [aria-expanded='true']";

/** The parts of the box still opening (`FoldAway`): their transition starts with the next frame drawn, which a busy machine can draw late. */
const openingParts = (place: HTMLElement | null): Animation[] =>
    (place?.getAnimations?.({ subtree: true }) ?? []).filter(
        (animation) => "transitionProperty" in animation && animation.transitionProperty === "grid-template-rows",
    );

interface ComposerFold {
    /** Whether the box shows as one line. */
    isFolded: boolean;
    /** Whether it is folded or still opening: its parts are cut to their own height until then. */
    isMoving: boolean;
    /** Opens the box and puts the caret in it. */
    openAndFocus: () => void;
}

const OPEN_BOX: ComposerFold = { isFolded: false, isMoving: false, openAndFocus: () => {} };

const ComposerFoldContext = createContext<ComposerFold>(OPEN_BOX);

interface ComposerFoldPlaceProps {
    /** The chat the box belongs to: another one starts with the box open. */
    chatId: string | undefined;
    children: ReactNode;
    className?: string;
    enabled: boolean;
    viewport: () => HTMLElement | null;
}

/**
 * The message box's place at the end of a chat. While the person reads, scrolled away from the end, the box shows as one line and
 * gives its room to the text; a click, a key or the end of the chat opens it.
 *
 * The place keeps the open box's height while it is folded and until it has opened, empty above the one line. So the chat's own
 * height never changes: nothing the person reads moves, and the scroll logic that holds them at the end (`thread-viewport.tsx`)
 * sees no difference.
 */
export const ComposerFoldPlace: FC<ComposerFoldPlaceProps> = ({ chatId, children, className, enabled, viewport }) => {
    const placeRef = useRef<HTMLDivElement>(null);
    const [isFolded, setIsFolded] = useState(false);
    // The open box's height, from when it folds until it has opened again.
    const [reserved, setReserved] = useState<number | undefined>(undefined);
    const open = useCallback(() => setIsFolded(false), []);

    useEffect(() => {
        const element = enabled ? viewport() : null;
        const place = placeRef.current;

        if (!element || !place) {
            return undefined;
        }

        // The scroll bar stands beside the viewport, so the input is read on what holds both.
        const area = element.parentElement ?? element;
        let from = element.scrollTop;
        let inputAt = -Infinity;
        let isDragging = false;
        const onReaderScrolls = () => {
            inputAt = performance.now();
        };
        const onKeyDown = (event: KeyboardEvent) => {
            const isTyping = event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable='true']") !== null;

            if (!isTyping && !event.altKey && !event.ctrlKey && !event.metaKey && PAGING_KEYS.has(event.key)) {
                onReaderScrolls();
            }
        };
        const onPointerDown = (event: PointerEvent) => {
            isDragging = event.target instanceof Node && !element.contains(event.target);
        };
        const onPointerUp = () => {
            isDragging = false;
        };
        const onScroll = () => {
            const isAtEnd = element.scrollHeight - element.scrollTop - element.clientHeight <= END_PX;

            if (isAtEnd) {
                setIsFolded(false);
            }

            // A page still loading, a reply being written and a jump scroll too. Only the reader makes room for reading.
            if (isAtEnd || (!isDragging && performance.now() - inputAt > READER_MS)) {
                from = element.scrollTop;

                return;
            }

            if (Math.abs(element.scrollTop - from) < FOLD_AFTER_PX || place.querySelector(KEEPS_OPEN)) {
                return;
            }

            from = element.scrollTop;
            // A box that is still opening has its height reserved already.
            setReserved((current) => current ?? place.offsetHeight);
            setIsFolded(true);
        };
        // A press on Stop or another button does its own thing: opening the box would move the button away under the pointer.
        const onEnter = (event: Event) => {
            if (!(event.target instanceof Element && event.target.closest(MESSAGE_FIELD))) {
                return;
            }

            // The distance counts from where the person last had the box open.
            from = element.scrollTop;
            setIsFolded(false);
        };

        area.addEventListener("wheel", onReaderScrolls, { passive: true });
        area.addEventListener("touchmove", onReaderScrolls, { passive: true });
        area.addEventListener("keydown", onKeyDown);
        area.addEventListener("pointerdown", onPointerDown, { passive: true });
        globalThis.addEventListener("pointerup", onPointerUp);
        globalThis.addEventListener("pointercancel", onPointerUp);
        element.addEventListener("scroll", onScroll, { passive: true });
        place.addEventListener("focusin", onEnter);
        place.addEventListener("click", onEnter);

        return () => {
            area.removeEventListener("wheel", onReaderScrolls);
            area.removeEventListener("touchmove", onReaderScrolls);
            area.removeEventListener("keydown", onKeyDown);
            area.removeEventListener("pointerdown", onPointerDown);
            globalThis.removeEventListener("pointerup", onPointerUp);
            globalThis.removeEventListener("pointercancel", onPointerUp);
            element.removeEventListener("scroll", onScroll);
            place.removeEventListener("focusin", onEnter);
            place.removeEventListener("click", onEnter);
            setIsFolded(false);
            setReserved(undefined);
        };
    }, [chatId, enabled, viewport]);

    // While it is folded, something can appear in it that the person has to see: a request, a draft put there from elsewhere, a menu
    // a shortcut opened, a microphone that went live.
    useEffect(() => {
        const place = placeRef.current;

        if (!isFolded || !place) {
            return undefined;
        }

        const check = () => {
            if (place.querySelector(KEEPS_OPEN)) {
                open();
            }
        };
        const observer = new MutationObserver(check);

        check();
        observer.observe(place, {
            attributeFilter: ["aria-expanded", "data-keeps-open", "data-request-card"],
            attributes: true,
            childList: true,
            subtree: true,
        });

        return () => observer.disconnect();
    }, [isFolded, open]);

    // Its height is its own again once it has opened.
    useEffect(() => {
        if (isFolded || reserved === undefined) {
            return undefined;
        }

        let isCurrent = true;
        const release = () => {
            if (isCurrent) {
                setReserved(undefined);
            }
        };
        const timer = setTimeout(() => {
            const opening = openingParts(placeRef.current);

            if (opening.length === 0) {
                release();

                return;
            }

            void Promise.allSettled(opening.map(async (transition) => await transition.finished)).then(release);
        }, FOLD_MS);

        return () => {
            isCurrent = false;
            clearTimeout(timer);
        };
    }, [isFolded, reserved]);

    const fold = useMemo(() => {
        return {
            isFolded,
            isMoving: reserved !== undefined,
            openAndFocus: () => {
                open();
                // The person is reading further up: the caret goes in without the browser scrolling to it.
                placeRef.current?.querySelector<HTMLElement>(MESSAGE_FIELD)?.focus({ preventScroll: true });
            },
        };
    }, [isFolded, open, reserved]);

    return (
        <div className={className} data-folded={isFolded || undefined} ref={placeRef} style={reserved === undefined ? undefined : { minHeight: reserved }}>
            <ComposerFoldContext value={fold}>{children}</ComposerFoldContext>
        </div>
    );
};

/** Whether the box around the caller is folded. Always open where nothing scrolls behind it (a page, a comparison). */
export const useComposerFold = (): ComposerFold => use(ComposerFoldContext);

interface FoldAwayProps {
    children: ReactNode;

    /**
     * It holds the message field, so it can still be focused while it is folded away, which opens the box: Tab, F6 and a shortcut
     * reach the field as always, and a caret in it stays there.
     */
    holdsField?: boolean;
    /** Folds only while this is true. */
    when?: boolean;
}

/** A part of the box that is not on the one line. Unless it holds the message field, it takes no focus and is not read out while folded. */
export const FoldAway: FC<FoldAwayProps> = ({ children, holdsField = false, when = true }) => {
    const fold = useComposerFold();
    const isFolded = fold.isFolded && when;

    return (
        <div
            className={cn(
                "grid motion-safe:transition-[grid-template-rows,opacity] motion-safe:duration-200 motion-safe:ease-out",
                isFolded ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]",
            )}
            inert={isFolded && !holdsField}
        >
            <div className={cn("min-h-0 min-w-0", fold.isMoving && "overflow-hidden")}>{children}</div>
        </div>
    );
};
