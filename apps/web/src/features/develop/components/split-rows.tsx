import type { DiffPair } from "@neore/client-runtime";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import type { PointerEvent, ReactNode } from "react";

export type SplitSide = "new" | "old";

interface SplitRowsOptions {
    as: "div" | "span";
    /** As wide as what a real row has before its text. */
    gutter: string;
    lines: ReadonlyArray<{ text: string }>;
    pairs: ReadonlyArray<DiffPair>;
    /** Draws the line at this position of the patch; on a side, or across both. */
    row: (index: number, side?: SplitSide) => ReactNode;
    tokens: ReadonlyArray<DiffLineTokens>;
}

/**
 * The rows of a diff side by side: a pair is one row of a grid, so both sides stay in line however their text wraps. An unchanged line is
 * drawn a second time on the old side, for the eye and for copying only: the line itself, with its controls, is the one on the new side.
 * What hangs off a line (`data-diff-cards`) stands under its row, across both.
 */
export const splitRows = ({ as: Cell, gutter, lines, pairs, row, tokens }: SplitRowsOptions): ReactNode[] =>
    pairs.map((pair, position) => {
        if ("full" in pair) {
            return row(pair.full);
        }

        const empty = (side: SplitSide): ReactNode => <Cell aria-hidden className="bg-muted/40" data-side={side} />;
        const copyOf = (index: number): ReactNode => (
            <Cell aria-hidden className="flex" data-side="old">
                <span className={cn("shrink-0", gutter)} />
                <span className="min-w-0 flex-1 px-1 wrap-anywhere whitespace-pre-wrap">
                    {lines[index]?.text ? <DiffLineContent text={lines[index].text} tokens={tokens[index]} /> : " "}
                </span>
            </Cell>
        );
        const old = pair.old === pair.new && pair.old !== null ? copyOf(pair.old) : pair.old !== null && row(pair.old, "old");

        return (
            <Cell
                className="*:data-[side=new]:border-border/50 grid grid-cols-2 *:min-w-0 *:data-diff-cards:order-1 *:data-diff-cards:col-span-2 *:data-[side=new]:border-s"
                // eslint-disable-next-line react-x/no-array-index-key -- the patch is static text: a row is its place in it
                key={position}
            >
                {old || empty("old")}
                {pair.new === null ? empty("new") : row(pair.new, "new")}
            </Cell>
        );
    });

/**
 * A press on one side leaves the other out of the selection, so a copy takes one file's text (`data-copy-side` in `global.css`; the new file's
 * until a press, as for "select all"). Set on the element itself: as state it would draw every row of the diff again.
 */
export const takeCopySide = (event: PointerEvent<HTMLElement>): void => {
    const { currentTarget, target } = event;
    const side = (target as Element).closest<HTMLElement>("[data-side]")?.dataset.side;

    if (side !== undefined) {
        currentTarget.dataset.copySide = side;
    }
};
