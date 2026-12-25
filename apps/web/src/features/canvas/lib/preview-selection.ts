/**
 * The text the person selected in a preview page. The app cannot read a selection inside the frame, whose origin is opaque, so the
 * bridge in the page sends it (`preview-srcdoc.ts`). The page is untrusted and can send any text at any time. So a message only fills a
 * bar in the app's own interface, with the text shown as a quote; nothing reaches the composer until the person presses the app's
 * button, and then it is a quote they read before they send it.
 */

import { stripHiddenText } from "@neore/ai/utils";

import { stripControlCharacters } from "./preview-reply";
import { PREVIEW_MESSAGE_SOURCE, PREVIEW_SELECTION_MAX_LENGTH } from "./preview-srcdoc";

export interface PreviewSelection {
    /** More than `PREVIEW_SELECTION_MAX_LENGTH` was selected: it is refused, not cut, and the person is told. */
    isTooLong: boolean;
    text: string;
}

/** The selection in a `message` payload: `null` when the page says nothing is selected, `undefined` when it is no selection message. */
export const parsePreviewSelection = (data: unknown): PreviewSelection | null | undefined => {
    if (typeof data !== "object" || data === null) {
        return undefined;
    }

    const candidate = data as { source?: unknown; text?: unknown; type?: unknown };

    if (candidate.source !== PREVIEW_MESSAGE_SOURCE || candidate.type !== "selection" || typeof candidate.text !== "string") {
        return undefined;
    }

    if (candidate.text.length > PREVIEW_SELECTION_MAX_LENGTH) {
        return { isTooLong: true, text: "" };
    }

    const text = stripHiddenText(stripControlCharacters(candidate.text)).text.trim();

    return text === "" ? null : { isTooLong: false, text };
};

/**
 * What a message from the frame `frameKey` makes of the selection, or `undefined` to leave it as it is. Only the frame on screen counts,
 * and it can open the bar only while the focus is in it. That keeps out a page nobody uses, not a hostile one, which can take the focus in
 * some browsers: what protects the composer is the app's button. That nothing is selected any more is taken at any time.
 */
export const acceptPreviewSelection = ({
    data,
    frameKey,
    isFocused,
    visibleKey,
}: {
    data: unknown;
    frameKey: number;
    isFocused: boolean;
    visibleKey: number;
}): PreviewSelection | null | undefined => {
    if (frameKey !== visibleKey) {
        return undefined;
    }

    const selection = parsePreviewSelection(data);

    return isFocused || selection === null ? selection : undefined;
};
