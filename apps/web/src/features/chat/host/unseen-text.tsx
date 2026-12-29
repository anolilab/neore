"use client";

import { useLingui } from "@lingui/react/macro";
import type { UnseenKind, UnseenPiece } from "@neore/ai/utils/unseen-text";
import { markUnseen, unseenName } from "@neore/ai/utils/unseen-text";
import type { FC } from "react";
import { useMemo } from "react";

const FoldedNote: FC = () => {
    const { t } = useLingui();
    const example = "<U+200B>";

    return (
        <span className="text-muted-foreground font-sans italic">
            [{t`There are too many hidden characters to mark each one. From here on they are written in the text, like ${example}.`}]{" "}
        </span>
    );
};

/**
 * Text an agent wrote, with each character nobody would see shown as its code in place (`U+202E`), made as an element of its own: a
 * command that has the letters `U+202E` typed in it is plain text and cannot pass for one. Display only; what is answered or run
 * is never read back from here. It has a direction of its own, so a right-to-left letter in it cannot turn the words around it.
 */
export const UnseenPieces: FC<{ pieces: ReadonlyArray<UnseenPiece> }> = ({ pieces }) => (
    <bdi dir="ltr">
        {pieces.map((piece, index) =>
            piece.kind === "mark" ? (
                <span
                    aria-label={unseenName(piece.codePoint)}
                    className={
                        piece.alarm
                            ? "mx-px inline-block rounded-sm bg-amber-700 px-1 font-sans text-[0.85em] whitespace-nowrap text-white dark:bg-amber-300 dark:text-black"
                            : "text-muted-foreground mx-px inline-block rounded-sm px-1 font-sans text-[0.85em] whitespace-nowrap outline outline-dotted"
                    }
                    // eslint-disable-next-line react-x/no-array-index-key -- the pieces of one text never move
                    key={index}
                    role="img"
                >
                    {piece.label}
                </span>
            ) : (
                // eslint-disable-next-line react-x/no-array-index-key -- the pieces of one text never move
                <span key={index}>
                    {piece.kind === "folded" && <FoldedNote />}
                    {piece.text}
                </span>
            ),
        )}
    </bdi>
);

/** Draws {@link UnseenPieces} of one text. `kind`: a command or a path, a file's content, or words. */
export const UnseenText: FC<{ kind: UnseenKind; text: string }> = ({ kind, text }) => {
    const { pieces } = useMemo(() => markUnseen(text, { kind }), [kind, text]);

    return <UnseenPieces pieces={pieces} />;
};

/** The text with each hidden character spelled `<U+202E>` in it, for a place that takes a string (a sentence, an accessible name). */
export const spelled = (text: string, kind: UnseenKind): string => markUnseen(text, { kind }).plain;

/** Whether words this page itself puts on a card (a heading, a title it read) hold a hidden character that nothing explains. */
export const wordsHideText = (words: ReadonlyArray<string | null | undefined>): boolean =>
    words.some((text) => markUnseen(text ?? "", { kind: "prose" }).hasAlarm);

/** The one line on a card whose request holds such a character. Its `id` is what the Allow button points at as its description. */
export const UnseenWarning: FC<{ id: string }> = ({ id }) => {
    const { t } = useLingui();

    return (
        <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" id={id} role="alert">
            {t`This request contains hidden characters. Where it is shown here, each one is written as its code. Check it before you allow it.`}
        </p>
    );
};
