import { composerInputNear } from "@/features/chat/split/focus-composer";

import { REQUEST_CARD } from "./use-request-keys";

const find = (selector: string | undefined): HTMLElement | null => (selector === undefined ? null : document.querySelector<HTMLElement>(selector));

/**
 * Where the focus goes once `card` has left the page, when it held the focus: the same control where the card went, else the card
 * itself, else the next request in the tray, else the message box. Not the message box on a touch screen, where the focus would open the
 * keyboard. Called while the card is still there; the focus moves once React has put the page together again.
 */
export const focusAfterCard = (card: HTMLElement | null | undefined, tray: HTMLElement | undefined): void => {
    const { activeElement } = document;

    if (!card || !activeElement || !card.contains(activeElement)) {
        return;
    }

    const control = activeElement.id === "" ? undefined : `#${CSS.escape(activeElement.id)}`;
    const label = card.getAttribute("aria-labelledby");
    const samePlace = label === null ? undefined : `[role="group"][aria-labelledby="${CSS.escape(label)}"]`;

    queueMicrotask(() => {
        // Something else has taken the focus meanwhile: it keeps it.
        if (document.activeElement && document.activeElement !== document.body) {
            return;
        }

        const next = tray?.querySelector<HTMLElement>(REQUEST_CARD);
        const isTouch = globalThis.matchMedia("(pointer: coarse)").matches;
        const message = isTouch ? null : composerInputNear(tray ?? null);

        (find(control) ?? find(samePlace) ?? next ?? message)?.focus();
    });
};
