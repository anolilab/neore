import type { CSSProperties, ReactNode } from "react";

/** A diff with more lines than this is drawn in blocks; up to it, the rows stand as they are. */
const BLOCKS_FROM = 500;

const BLOCK_LINES = 100;
const TAB_COLUMNS = 8;

/** How many columns of a monospaced font a line takes. */
const columnsOf = (text: string): number =>
    text.split("\t").reduce((columns, part, index) => (index === 0 ? 0 : (Math.floor(columns / TAB_COLUMNS) + 1) * TAB_COLUMNS) + part.length, 0);

interface DiffBlocksProps {
    as?: "div" | "span";
    /** The rows, one per line. */
    children: ReadonlyArray<ReactNode>;
    /** The layout the rows have from their parent. */
    className: "block" | "grid";
    /** What a row has beside its text, in rem. */
    gutter: number;
    lines: ReadonlyArray<{ text: string }>;
    /** How many lines the whole diff has, where these are one file of it: many small files are a large diff too. */
    total?: number;
}

/**
 * The rows of a diff. Those of a large one stand in blocks that the browser styles, lays out and paints only near the viewport (`.diff-block`
 * in `global.css`). Every row is in the page all the time, so find in page, selection, focus and screen readers have the whole diff.
 */
const DiffBlocks = ({ as: Block = "div", children, className, gutter, lines, total = children.length }: DiffBlocksProps) => {
    if (total <= BLOCKS_FROM) {
        return children;
    }

    const columns = lines.reduce((widest, { text }) => Math.max(widest, columnsOf(text)), 0);

    return Array.from({ length: Math.ceil(children.length / BLOCK_LINES) }, (_, block) => {
        const own = children.slice(block * BLOCK_LINES, (block + 1) * BLOCK_LINES);
        const style = { "--diff-lines": own.length, "--diff-width": `calc(${String(columns)}ch + ${String(gutter)}rem)` } as CSSProperties;

        return (
            <Block className={`diff-block ${className}`} key={block} role="presentation" style={style}>
                {own}
            </Block>
        );
    });
};

export default DiffBlocks;
