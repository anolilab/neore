import type { RefObject } from "react";
import { useEffect } from "react";

import { isModalOpen } from "@/features/chat/split/tab-shortcuts";

/** A card this new takes no key: the press that answered the one before it, or that the person aimed elsewhere, must not answer it. */
export const REQUEST_KEY_DELAY_MS = 500;

/** A card with something to answer. One whose answer is on its way is none: the keys are then the next card's. */
export const REQUEST_CARD = "[data-request-card]";

/** On the card the keys act on, while a tray listens. */
const ACTIVE_REQUEST = "data-request-active";

/** The digit keys by their place on the keyboard: a French layout types a digit only with Shift. */
const DIGIT = /^(?:Digit|Numpad)([1-9])$/;

/** The control a key stands for on a card: its main button, its refusal, or a numbered choice. */
const controlFor = (card: Element, { code, key }: KeyboardEvent): HTMLElement | null => {
    if (key === "Enter") {
        return card.querySelector("[data-request-primary]");
    }

    if (key === "Escape") {
        return card.querySelector("[data-request-refuse]");
    }

    const digit = DIGIT.exec(code)?.[1];

    return digit === undefined ? null : card.querySelector(`[data-request-choice="${CSS.escape(digit)}"]`);
};

/**
 * Whether nothing holds the keyboard: the page itself has the focus, or a request card (never one of its controls). Selected text holds
 * it too: the person is about to copy or quote it.
 */
const isKeyboardFree = (): boolean => {
    const { activeElement, body, documentElement } = document;

    if (document.getSelection()?.isCollapsed === false) {
        return false;
    }

    return activeElement === null || activeElement === body || activeElement === documentElement || activeElement.matches(REQUEST_CARD);
};

const isPlainPress = (event: KeyboardEvent): boolean =>
    !event.repeat && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;

/**
 * Answers the first request card in `container` from the keyboard: Enter runs its main button, Escape refuses it, a digit picks the
 * choice with that number. Only while nothing holds the keyboard, so a message being typed is never an answer. A modifier, a held key,
 * an IME composition and an open dialog or menu leave the key alone, and so does a card that is only just the first.
 */
export const useRequestKeys = (container: RefObject<HTMLElement | null>): void => {
    useEffect(() => {
        let first: Element | null = null;
        let firstSince = 0;
        // The first card shows the key hints (`request-control.tsx`), and its keys count from the moment it became the first.
        const noteFirst = () => {
            const next = container.current?.querySelector(REQUEST_CARD) ?? null;

            if (next !== first) {
                first?.removeAttribute(ACTIVE_REQUEST);
                next?.setAttribute(ACTIVE_REQUEST, "");
                first = next;
                firstSince = performance.now();
            }
        };
        const observer = new MutationObserver(noteFirst);

        noteFirst();

        if (container.current) {
            observer.observe(container.current, { attributeFilter: ["data-request-card"], attributes: true, childList: true, subtree: true });
        }

        const onKeyDown = (event: KeyboardEvent) => {
            if (!isPlainPress(event) || !isKeyboardFree() || isModalOpen()) {
                return;
            }

            const control = first ? controlFor(first, event) : null;

            if (!control || control.matches(":disabled") || performance.now() - firstSince < REQUEST_KEY_DELAY_MS) {
                return;
            }

            // Taken in the capture phase: the app's own Escape and list keys would otherwise act on the same press.
            event.preventDefault();
            event.stopPropagation();
            control.click();
        };

        globalThis.addEventListener("keydown", onKeyDown, { capture: true });

        return () => {
            observer.disconnect();
            globalThis.removeEventListener("keydown", onKeyDown, { capture: true });
        };
    }, [container]);
};
