"use client";

import { useLingui } from "@lingui/react/macro";
import type { UnseenKind } from "@neore/ai/utils/unseen-text";
import { inputTexts, markUnseen } from "@neore/ai/utils/unseen-text";
import type { FC } from "react";
import { useMemo } from "react";

/**
 * Text an agent wrote, with each character nobody would see shown as its code in place (`U+202E`), made as an element of its own: a
 * command that has the letters `U+202E` typed in it is plain text and cannot pass for one. Display only; what is answered or run
 * is never read back from here. Put it in an element with `dir="ltr"` and `isolate` (see `UNSEEN_BLOCK`), so a right-to-left
 * letter in it cannot turn the words around it.
 */
export const UnseenText: FC<{ kind?: UnseenKind; text: string }> = ({ kind, text }) => {
    const { pieces } = useMemo(() => markUnseen(text, { kind }), [kind, text]);

    return (
        <>
            {pieces.map((piece, index) =>
                piece.kind === "text" ? (
                    // eslint-disable-next-line react-x/no-array-index-key -- the pieces of one text never move
                    <span key={index}>{piece.text}</span>
                ) : (
                    <span
                        aria-label={piece.label}
                        className={
                            piece.alarm
                                ? "mx-px inline-block rounded-sm bg-amber-700 px-1 font-sans text-[0.85em] whitespace-nowrap text-white dark:bg-amber-300 dark:text-black"
                                : "text-muted-foreground mx-px inline-block rounded-sm px-1 font-sans text-[0.85em] whitespace-nowrap outline outline-dotted"
                        }
                        data-unseen={piece.label}
                        // eslint-disable-next-line react-x/no-array-index-key -- the pieces of one text never move
                        key={index}
                        role="img"
                    >
                        {piece.label}
                    </span>
                ),
            )}
        </>
    );
};

/** The text with each hidden character spelled `<U+202E>` in it, for a place that takes a string (a sentence, an accessible name). */
export const spelled = (text: string, kind?: UnseenKind): string => markUnseen(text, { kind }).plain;

/** The direction of a block that holds an agent's text: its own, isolated from the page around it. */
export const UNSEEN_BLOCK = { className: "isolate [unicode-bidi:isolate]", dir: "ltr" } as const;

/**
 * Whether any of `texts` holds a hidden character that nothing explains (a joiner inside a word, or an emoji sequence, does not
 * count). A command's `\r` always counts; in `proseTexts` (a plan, words) a `\r\n` is only a line end and a look-alike space is the
 * writer's own.
 */
export const hasUnseenAlarm = (texts: (string | undefined)[], proseTexts: (string | undefined)[] = []): boolean =>
    texts.some((text) => text !== undefined && markUnseen(text).hasAlarm) ||
    proseTexts.some((text) => text !== undefined && markUnseen(text, { kind: "prose" }).hasAlarm);

/** Whether any string of a call's arguments holds a hidden character that nothing explains, each judged by what it is (`inputTexts`). */
export const inputHasUnseenAlarm = (input: unknown, toolName?: string): boolean =>
    inputTexts(input, toolName).some(({ kind, text, tooDeep }) => tooDeep === true || markUnseen(text, { kind }).hasAlarm);

/** Whether `text` holds any mark at all, quiet or not: a text that does is drawn through `UnseenText`, never as Markdown. */
export const hasUnseenMarks = (text: string, kind?: UnseenKind): boolean => markUnseen(text, { kind }).hasMarks;

/** The one line above a card whose text holds such a character. Its `id` is what the Allow button points at as its description. */
export const UnseenWarning: FC<{ id: string }> = ({ id }) => {
    const { t } = useLingui();

    return (
        <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" id={id} role="alert">
            {t`This text contains hidden characters. Each one is shown as its code, where it stands. Check it before you allow it.`}
        </p>
    );
};
