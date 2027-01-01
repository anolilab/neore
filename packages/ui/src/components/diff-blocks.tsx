import type { CSSProperties, ReactElement, ReactNode } from "react";

/** A diff with more lines than this is drawn in blocks; up to it, the rows stand as they are. */
const BLOCKS_FROM = 500;

const BLOCK_LINES = 100;
const TAB_COLUMNS = 8;

/** How many columns of a monospaced font a line takes. */
const columnsOf = (text: string): number =>
    text.split("\t").reduce((columns, part, index) => (index === 0 ? 0 : (Math.floor(columns / TAB_COLUMNS) + 1) * TAB_COLUMNS) + part.length, 0);

type RowKind = "file" | "gap" | "patch";

interface DiffBlocksProps {
    as?: "div" | "span";
    /** The rows, one per line. */
    children: ReadonlyArray<ReactNode>;
    /** The layout the rows have from their parent. */
    className: "block" | "grid";
    /** What a row has beside its text, in rem. */
    gutter: number;
    lines: ReadonlyArray<{ text: string }>;

    /**
     * What each row is, where some are no line of the diff: a `file` line put in between, or the `gap` that is still left out. Blocks are cut
     * by the diff's own lines alone, so rows that come in move none to another block.
     */
    rowKinds?: ReadonlyArray<RowKind>;

    /**
     * Where each row stands in the whole diff, where some of its lines are not drawn: blocks are cut by this, so a line that is shown or
     * hidden moves none to another block.
     */
    rowPlaces?: ReadonlyArray<number>;
    /** How many lines the whole diff has, where these are one file of it: many small files are a large diff too. */
    total?: number;
}

interface Row {
    kind: RowKind;
    node: ReactNode;
    place: number | undefined;
}

interface Block {
    name: number;
    rows: Row[];
}

/** The rows by hundreds of the diff's own lines. What is put in between belongs with the line after it, and at the end with the last one. */
const cutBlocks = (rows: ReadonlyArray<Row>): Block[] => {
    const blocks: Block[] = [{ name: 0, rows: [] }];
    let own = 0;
    let between: Row[] = [];

    for (const row of rows) {
        between.push(row);

        if (row.kind === "patch") {
            const name = Math.floor((row.place ?? own) / BLOCK_LINES);

            own += 1;

            // Never back to an earlier one: the rows stand in their order.
            if (name > (blocks.at(-1)?.name ?? 0)) {
                blocks.push({ name, rows: [] });
            }

            blocks.at(-1)?.rows.push(...between);
            between = [];
        }
    }

    blocks.at(-1)?.rows.push(...between);

    return blocks.filter((block) => block.rows.length > 0);
};

/** Runs of put-in lines longer than a block, by hundreds; every other row as it stands. */
const cutRuns = (rows: ReadonlyArray<Row>): (Row | Row[])[] => {
    const cut: (Row | Row[])[] = [];
    let run: Row[] = [];
    const finish = (): void => {
        if (run.length > BLOCK_LINES) {
            for (let start = 0; start < run.length; start += BLOCK_LINES) {
                cut.push(run.slice(start, start + BLOCK_LINES));
            }
        } else {
            cut.push(...run);
        }

        run = [];
    };

    for (const row of rows) {
        if (row.kind === "file") {
            run.push(row);
        } else {
            finish();
            cut.push(row);
        }
    }

    finish();

    return cut;
};

/**
 * The rows of a diff. Those of a large one stand in blocks that the browser styles, lays out and paints only near the viewport (`.diff-block`
 * in `global.css`). Every row is in the page all the time, so find in page, selection, focus and screen readers have the whole diff.
 */
const DiffBlocks = ({ as: Block = "div", children, className, gutter, lines, rowKinds, rowPlaces, total = children.length }: DiffBlocksProps) => {
    const isLarge = total > BLOCKS_FROM;

    if (!isLarge && rowKinds === undefined) {
        return children;
    }

    const columns = lines.reduce((widest, { text }) => Math.max(widest, columnsOf(text)), 0);
    const block = (key: string, count: number, content: ReactNode): ReactNode => (
        <Block
            className={`diff-block ${className}`}
            key={key}
            role="presentation"
            style={{ "--diff-lines": count, "--diff-width": `calc(${String(columns)}ch + ${String(gutter)}rem)` } as CSSProperties}
        >
            {content}
        </Block>
    );
    const draw = (rows: ReadonlyArray<Row>): ReactNode[] =>
        cutRuns(rows).map((part) =>
            Array.isArray(part)
                ? block(
                      `run:${String((part[0]?.node as ReactElement | undefined)?.key)}`,
                      part.length,
                      part.map(({ node }) => node),
                  )
                : part.node,
        );
    const rows = children.map((node, index): Row => {
        return { kind: rowKinds?.[index] ?? "patch", node, place: rowPlaces?.[index] };
    });

    return isLarge ? cutBlocks(rows).map(({ name, rows: own }) => block(String(name), own.length, draw(own))) : draw(rows);
};

export default DiffBlocks;
