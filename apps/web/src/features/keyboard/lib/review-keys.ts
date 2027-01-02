import type { KeyboardEvent } from "react";
import { flushSync } from "react-dom";

import isImeKey from "@/lib/is-ime-key";

export type ReviewMove = "nextChange" | "nextFile" | "nextUnviewed" | "previousChange" | "previousFile";
type ReviewAction = ReviewMove | "toggleViewed";

const ACTIONS: Readonly<Record<string, ReviewAction>> = {
    j: "nextChange",
    k: "previousChange",
    n: "nextFile",
    p: "previousFile",
    u: "nextUnviewed",
    v: "toggleViewed",
};

/** What a key press asks of a diff review. `hasViewed` is whether the files carry viewed marks: without them `v` and `u` are nobody's. */
export const reviewActionOf = (event: globalThis.KeyboardEvent, hasViewed: boolean): ReviewAction | undefined => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented || isImeKey(event)) {
        return undefined;
    }

    // Caps Lock types a capital.
    const key = event.key.toLowerCase();
    const action = Object.hasOwn(ACTIONS, key) ? ACTIONS[key] : undefined;

    return !hasViewed && (action === "nextUnviewed" || action === "toggleViewed") ? undefined : action;
};

/** A place in a review. `file` is -1 before the first file, `hunk` is -1 on the file itself, before its first change. */
export interface ReviewPlace {
    file: number;
    hunk: number;
}

export interface ReviewFiles {
    count: number;
    /** How many changes a file's diff draws, open or not: 0 without a drawable patch. */
    hunksOf: (file: number) => number;
    /** Absent where files carry no viewed marks. "Viewed, changed since" is not viewed. */
    isViewed?: (file: number) => boolean;
}

/**
 * Where a move leads, `undefined` to stay put: nothing wraps. A file without a drawable change is a stop of its own, so it is not
 * passed over unseen.
 */
export const nextReviewPlace = (move: ReviewMove, from: ReviewPlace, files: ReviewFiles): ReviewPlace | undefined => {
    const onFile = (file: number): ReviewPlace | undefined => (file >= 0 && file < files.count ? { file, hunk: -1 } : undefined);

    switch (move) {
        case "nextChange": {
            if (from.file >= 0 && from.hunk + 1 < files.hunksOf(from.file)) {
                return { file: from.file, hunk: from.hunk + 1 };
            }

            const next = onFile(from.file + 1);

            return next && files.hunksOf(next.file) > 0 ? { ...next, hunk: 0 } : next;
        }
        case "nextFile": {
            return onFile(from.file + 1);
        }
        case "nextUnviewed": {
            for (let file = from.file + 1; file < files.count; file += 1) {
                if (files.isViewed?.(file) !== true) {
                    return onFile(file);
                }
            }

            return undefined;
        }
        case "previousChange": {
            if (from.hunk > 0) {
                return { file: from.file, hunk: from.hunk - 1 };
            }

            const previous = onFile(from.file - 1);

            // The last change of the file before, or that file itself when it draws none (-1).
            return previous && { ...previous, hunk: files.hunksOf(previous.file) - 1 };
        }
        case "previousFile": {
            return onFile(from.file - 1);
        }
        default: {
            return undefined;
        }
    }
};

/** The marks a view puts on its elements: each file, what takes focus for the file, for each change, its viewed checkbox, and the panel its diff is in. */
const FILE = "[data-review-file]";
const FILE_TARGET = "[data-review-file-target]";
const HUNK = "[data-review-hunk]";
const VIEWED = "[data-review-viewed]";
const PANEL = "[data-review-panel]";
/** One of several diffs in a row with its heading, and the button that opens it; a part without a diff has none. */
const PART = "[data-review-part]";
const PART_TOGGLE = "[data-review-part-toggle]";

/** Where a letter is typed or picks an option, and what takes the keyboard while it is open. */
const KEEPS_KEYS =
    'input, textarea, select, dialog, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="menu"], [role="dialog"], [role="alertdialog"]';

/** Whether a press belongs to the review: in one of its files, not in a field or an open layer nested there. */
const isReviewTarget = (container: HTMLElement, target: Element): boolean => {
    const keeper = target.closest(KEEPS_KEYS);

    // React also hands over a press from a menu or dialog drawn elsewhere on the page. A layer around the container (the dialog a diff is
    // shown in) keeps nothing from it.
    return container.contains(target) && (keeper === null || keeper.contains(container));
};

const placeOf = (files: ReadonlyArray<HTMLElement>, target: Element): ReviewPlace => {
    const file = files.findIndex((element) => element.contains(target));
    // In document order: the changes that start before the target, or at it.
    const elements = [...(files[file]?.querySelectorAll("*") ?? [])];
    const before = elements.slice(0, elements.indexOf(target) + 1);

    return { file, hunk: before.filter((element) => element.matches(HUNK)).length - 1 };
};

/** How many changes a file draws now, for a view whose files are all drawn. */
export const drawnHunksOf =
    (container: HTMLElement) =>
    (file: number): number =>
        container.querySelectorAll(FILE)[file]?.querySelectorAll(HUNK).length ?? 0;

/** Whether a file of the review is open, so that its changes are drawn. */
export const isReviewFileOpen = (container: HTMLElement, file: number): boolean =>
    container.querySelectorAll(FILE)[file]?.querySelector(FILE_TARGET)?.getAttribute("aria-expanded") === "true";

const focusPlace = (file: HTMLElement | undefined, hunk: number, opens: boolean): void => {
    const header = file?.matches(FILE_TARGET) ? file : file?.querySelector<HTMLElement>(FILE_TARGET);

    // A closed file draws no change: it is opened as its own button does it, and drawn before focus moves in.
    if (opens && header?.getAttribute("aria-expanded") === "false") {
        flushSync(() => header.click());
    }

    // A file that was closed can draw fewer changes than were counted.
    const changes = [...(file?.querySelectorAll<HTMLElement>(HUNK) ?? [])];
    const target = changes[Math.min(hunk, changes.length - 1)] ?? header;

    target?.focus({ preventScroll: true });
    // From its first column too: a row can be as wide as the longest line, and the diff scrolled sideways.
    target?.scrollIntoView({ block: "start", inline: "start" });
};

interface ReviewView extends ReviewFiles {
    /** A viewed file leaves the list once focus has left it. */
    hidesViewed?: boolean;
    /** One of several diffs in a row (`handleReviewPartKey`): a move past its end is left to what is around them. */
    isPart?: boolean;
    /** What the pointer was last pressed on. A press on a line focuses the panel around it: the keys go on from the line. */
    pressed?: Element | null;
}

/** Ticks the current file's own checkbox, so the press does all that a click on it does. */
const toggleViewed = (elements: ReadonlyArray<HTMLElement>, current: number, view: ReviewView): void => {
    const box = elements[current]?.querySelector<HTMLElement>(VIEWED);

    if (box == null || box.matches(':disabled, [aria-disabled="true"]')) {
        return;
    }

    const leaves = view.hidesViewed === true && view.isViewed?.(current) !== true;

    box.click();

    // The file is about to go: focus goes on to a file that stays. An only file stays while focus is in it.
    if (leaves) {
        focusPlace(elements[current + 1] ?? elements[current - 1], -1, false);
    }
};

/**
 * Taken even where it leads nowhere: a shortcut a person bound to the same letter must not run as well. React listens on the document, as the
 * shortcut manager does, so stopping the propagation alone would not keep the key from it.
 */
export const takeKey = (event: KeyboardEvent<HTMLElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation();
};

/**
 * The keys of a diff review, for the `onKeyDown` of the element that holds its files, so they are live only while focus is inside it.
 * The files are drawn in `view`'s order.
 */
export const handleReviewKey = (event: KeyboardEvent<HTMLElement>, view: ReviewView): void => {
    const target = event.target as Element;
    const action = reviewActionOf(event.nativeEvent, view.isViewed !== undefined);

    if (action === undefined || !isReviewTarget(event.currentTarget, target)) {
        return;
    }

    const elements = [...event.currentTarget.querySelectorAll<HTMLElement>(FILE)];
    const { pressed } = view;
    const from = placeOf(elements, pressed && target.closest(PANEL) !== null && target.contains(pressed) ? pressed : target);

    const place = action === "toggleViewed" ? undefined : nextReviewPlace(action, from, view);

    if (place === undefined && view.isPart) {
        return;
    }

    takeKey(event);

    if (action === "toggleViewed") {
        // A held key repeats its keydown: a repeat is no second toggle.
        if (!event.repeat) {
            toggleViewed(elements, from.file, view);
        }

        return;
    }

    if (place !== undefined) {
        // Going by change opens a file without one as well: it says there why it shows none.
        focusPlace(elements[place.file], place.hunk, action === "nextChange" || action === "previousChange");
    }
};

/**
 * The keys between several diffs in a row, for the `onKeyDown` of the element that holds them: from the heading of one into it, and past the
 * end of one into the next that has a diff, which is opened first. Inside a diff its own handler comes before this one.
 */
export const handleReviewPartKey = (event: KeyboardEvent<HTMLElement>): void => {
    const target = event.target as Element;
    const action = reviewActionOf(event.nativeEvent, false);

    if (action === undefined || !isReviewTarget(event.currentTarget, target)) {
        return;
    }

    takeKey(event);

    const parts = [...event.currentTarget.querySelectorAll<HTMLElement>(PART)];
    const current = Math.max(
        parts.findIndex((part) => part.contains(target)),
        0,
    );
    const isForward = action === "nextChange" || action === "nextFile";
    // A heading stands before its own diff.
    const next = target.closest(FILE) === null ? current : current + 1;
    const ahead = isForward ? parts.slice(next) : parts.slice(0, current).toReversed();
    const part = ahead.find((candidate) => candidate.querySelector(PART_TOGGLE) !== null);
    const toggle = part?.querySelector<HTMLElement>(PART_TOGGLE);

    if (toggle?.getAttribute("aria-expanded") === "false") {
        flushSync(() => toggle.click());
    }

    const files = [...(part?.querySelectorAll<HTMLElement>(FILE) ?? [])];
    const file = files.at(isForward ? 0 : -1);

    if (action === "nextChange") {
        focusPlace(file, 0, false);
    } else if (action === "previousChange") {
        focusPlace(file, (file?.querySelectorAll(HUNK).length ?? 0) - 1, false);
    } else {
        focusPlace(file, -1, false);
    }
};
