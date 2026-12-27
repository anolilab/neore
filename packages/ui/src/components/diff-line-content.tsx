import type { ReactNode } from "react";

import type { DiffLineTokens, DiffToken } from "../utils/diff-highlight";

/** The tokens of the text between two places of a line, each cut to it. */
const tokensBetween = (tokens: ReadonlyArray<DiffToken>, start: number, end: number): ReactNode[] => {
    const pieces: ReactNode[] = [];
    // The first token stands after the sign.
    let at = 1;

    for (const { style, value } of tokens) {
        const piece = value.slice(Math.max(0, start - at), Math.max(0, end - at));

        if (piece !== "") {
            pieces.push(
                style === undefined ? (
                    piece
                ) : (
                    <span className="text-(--diff-token) dark:text-(--diff-token-dark)" key={at} style={style}>
                        {piece}
                    </span>
                ),
            );
        }

        at += value.length;
    }

    return pieces;
};

interface DiffLineContentProps {
    /** The words that changed in the line, in order, by their place in `text` (`changedWordsOfLines`). They are for the eye: a row's name is the whole line. */
    changed?: ReadonlyArray<{ end: number; start: number }>;
    text: string;
    tokens: DiffLineTokens;
}

/**
 * The text of one diff line, with its leading `+`, `-` or space, coloured when it has tokens. The line is untrusted: every piece goes in as
 * React text, and all pieces together are exactly `text`.
 */
const DiffLineContent = ({ changed, text, tokens }: DiffLineContentProps) => {
    if (tokens === undefined && changed === undefined) {
        return text;
    }

    const code = tokens ?? [{ value: text.slice(1) }];
    const mark = text.startsWith("+") ? "diff-word bg-(--diff-word-add)" : "diff-word bg-(--diff-word-remove)";
    let at = 1;

    return (
        <>
            {text.slice(0, 1)}
            {changed?.map(({ end, start }) => {
                const before = tokensBetween(code, at, start);

                at = end;

                return [
                    ...before,
                    <span className={mark} key={`changed-${String(start)}`}>
                        {tokensBetween(code, start, end)}
                    </span>,
                ];
            })}
            {tokensBetween(code, at, text.length)}
        </>
    );
};

export default DiffLineContent;
