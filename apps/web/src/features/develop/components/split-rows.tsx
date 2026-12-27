import type { DiffRow } from "@neore/client-runtime";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import type { PointerEvent, ReactNode } from "react";

export type SplitSide = "new" | "old";

interface DrawRowsOptions {
    as: "div" | "span";
    /** Draws an unchanged line's text a second time, on the old side (`SplitCopy`). */
    copy: (at: number) => ReactNode;
    /** Draws the line at this position of the patch; on a side, or across the whole width. */
    line: (at: number, side?: SplitSide) => ReactNode;
    rows: ReadonlyArray<DiffRow>;
}

/**
 * The rows of a diff, in one column or side by side. A pair is one row of a grid, so both sides stay in line however their text wraps. An
 * unchanged line is drawn a second time on the old side, for the eye and for copying only: the line itself, with its controls, is the one on
 * the new side. What hangs off a line (`data-diff-cards`) stands under its row, across both.
 */
export const drawRows = ({ as: Cell, copy, line, rows }: DrawRowsOptions): ReactNode[] =>
    rows.map((row, position) => {
        if (row.kind !== "pair") {
            return line(row.at);
        }

        const empty = (side: SplitSide): ReactNode => <Cell aria-hidden className="bg-muted/40" data-side={side} />;
        const old = row.old === row.new && row.old !== null ? copy(row.old) : row.old !== null && line(row.old, "old");

        return (
            <Cell
                className="*:data-[side=new]:border-border/50 grid grid-cols-2 *:min-w-0 *:data-diff-cards:order-1 *:data-diff-cards:col-span-2 *:data-[side=new]:border-s"
                // eslint-disable-next-line react-x/no-array-index-key -- the patch is static text: a row is its place in it
                key={position}
                role="presentation"
            >
                {old || empty("old")}
                {row.new === null ? empty("new") : line(row.new, "new")}
            </Cell>
        );
    });

/** An unchanged line on the old side, where a real row has controls before its text (`gutter`: as wide as those). */
export const SplitCopy = ({
    as: Cell,
    className,
    gutter,
    index,
    text,
    tokens,
}: {
    as: "div" | "span";
    className?: string;
    gutter: string;
    /** The line's position in the patch, for what finds a line by the pointer. */
    index?: number;
    text: string | undefined;
    tokens: DiffLineTokens | undefined;
}) => (
    <Cell aria-hidden className={cn("flex", className)} data-line-copy={index} data-side="old">
        <span className={cn("shrink-0", gutter)} />
        <span className="min-w-0 flex-1 px-1 wrap-anywhere whitespace-pre-wrap">{text ? <DiffLineContent text={text} tokens={tokens} /> : " "}</span>
    </Cell>
);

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
