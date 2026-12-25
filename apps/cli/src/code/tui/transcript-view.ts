/**
 * The scrolling part of the screen: the blocks of a session as rows. Every row starts with a margin of two cells that only
 * this program writes and that says whose words follow, with or without colour:
 *
 *     `> ` the person   `| ` the agent   `: ` a tool, its title and its output   `~ ` the agent thinking or logging   `* ` Neore
 *
 * So whatever the agent writes, it cannot begin a row, and a copy of a question or a notice stays behind its margin.
 */
import { withoutPartialSecret } from "../secrets";
import type { Redactor } from "../transcript";
import type { Block, FileChange, ToolStatus } from "./conversation";
import { diffRole, renderMarkdown } from "./markdown";
import type { Role, Span } from "./style";
import { span, wrap } from "./style";
import { clean, trimLines } from "./text";

const MARGIN = 2;
/** Narrower than this a row is cut and not wrapped: a long text must not become more rows than fit in memory. */
const MIN_WIDTH = 10;
/** A folded output or change shows this many of its first and last rows. */
const FOLD_HEAD = 2;
const FOLD_TAIL = 3;

export interface TranscriptOptions {
    /** Show the whole output of every tool instead of its first and last lines. */
    isUnfolded: boolean;
    redactor: Redactor;
    secrets: ReadonlyArray<string>;
}

/** The agent's text ready to be laid out: escape sequences and invisible characters gone, then the keys. */
export const readable = (text: string, options: Pick<TranscriptOptions, "redactor" | "secrets">, isOpen = false): string => {
    const shown = clean(text);

    return options.redactor.whole(isOpen ? withoutPartialSecret(shown, options.secrets) : shown);
};

const withMargin = (margin: string, role: Role, rows: Span[][]): Span[][] => rows.map((row) => [span(margin, role), ...row]);

/** The rows of preformatted text: every space kept, broken at the edge. */
const lines = (text: string, width: number, role: (line: string) => Role): Span[][] =>
    text.split("\n").flatMap((line) => wrap([span(line, role(line))], width));

const fold = (rows: Span[][], isUnfolded: boolean): Span[][] => {
    const folded = rows.length - FOLD_HEAD - FOLD_TAIL;

    return isUnfolded || folded < 2
        ? rows
        : [...rows.slice(0, FOLD_HEAD), [span(`... ${String(folded)} rows folded, Ctrl-O shows them`, "dim")], ...rows.slice(-FOLD_TAIL)];
};

const STATUS_ROLES: Record<ToolStatus, Role> = { done: "good", failed: "bad", running: "accent", waiting: "warn" };

/** An edit as removed and added lines, without the lines both sides begin and end with. */
export const changeLines = ({ newText, oldText }: Pick<FileChange, "newText" | "oldText">): string[] => {
    const before = oldText === "" ? [] : oldText.split("\n");
    const after = newText === "" ? [] : newText.split("\n");
    let head = 0;
    let tail = 0;

    while (head < before.length && head < after.length && before[head] === after[head]) {
        head += 1;
    }

    while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) {
        tail += 1;
    }

    const kept = (line: string): string => ` ${line}`;

    return [
        ...before.slice(Math.max(0, head - 1), head).map((line) => kept(line)),
        ...before.slice(head, before.length - tail).map((line) => `-${line}`),
        ...after.slice(head, after.length - tail).map((line) => `+${line}`),
        ...before.slice(before.length - tail, before.length - tail + 1).map((line) => kept(line)),
    ];
};

/** What a tool wrote stands two cells further in than what this program says of the tool, so no output can pass for a call or its state. */
const indented = (rows: Span[][]): Span[][] => rows.map((row) => [span("  "), ...row]);

const toolRows = (block: Extract<Block, { kind: "tool" }>, width: number, options: TranscriptOptions): Span[][] => {
    const title = readable(block.title, options).replaceAll("\n", " ");
    const state = span(`[${block.status}] `, STATUS_ROLES[block.status]);
    const [first = [], ...others] = wrap([state, span(title, "strong")], width - 2, true);
    const rows = [first, ...indented(others)];
    const changes = block.changes.flatMap(({ newText, oldText, path }) => {
        const shown = { newText: readable(newText, options), oldText: readable(oldText, options) };
        // One change is of the file in the title; of several each says its own.
        const name = path !== "" && block.changes.length > 1 ? [`@@ ${readable(path, options).replaceAll("\n", " ")}`] : [];

        return [...name, ...changeLines(shown)];
    });

    if (changes.length > 0) {
        const edited = lines(changes.join("\n"), width - 2, diffRole);

        rows.push(...fold(indented(edited), options.isUnfolded));
    }

    // What the tool of an edit answers is a short word about it: folded away unless it failed.
    if (block.output !== "" && (changes.length === 0 || block.status === "failed" || options.isUnfolded)) {
        const printed = lines(trimLines(readable(block.output, options)), width - 2, () => "dim");

        rows.push(...fold(indented(printed), options.isUnfolded));
    }

    return withMargin(": ", "dim", rows);
};

const PLAN_MARKS = { done: "[done] ", now: "[now]  ", todo: "[todo] " } as const;
const PLAN_ROLES = { done: "good", now: "accent", todo: "dim" } as const;

/** One block in rows of `width` cells, margin included. */
const blockRows = (block: Block, width: number, options: TranscriptOptions): Span[][] => {
    const inner = Math.max(MIN_WIDTH, width - MARGIN);

    switch (block.kind) {
        case "answer": {
            const words = trimLines(readable(block.text, options, block.isOpen));

            return withMargin("| ", "accent", renderMarkdown(words, inner));
        }
        case "log":
        case "thought": {
            const words = trimLines(readable(block.text, options, block.isOpen));
            const rows = words.split("\n").flatMap((line) => wrap([span(line, "dim")], inner, true));

            return withMargin("~ ", "dim", block.kind === "thought" ? fold(rows, options.isUnfolded) : rows);
        }
        case "note": {
            return withMargin(
                "* ",
                block.isBad ? "bad" : "warn",
                block.text.split("\n").flatMap((line) => wrap([span(line, block.isBad ? "bad" : "plain")], inner, true)),
            );
        }
        case "person": {
            return withMargin(
                "> ",
                "strong",
                clean(block.text)
                    .split("\n")
                    .flatMap((line) => wrap([span(line, "strong")], inner, true)),
            );
        }
        case "plan": {
            const entries = block.entries.flatMap((entry) =>
                wrap([span(readable(entry.text, options).replaceAll("\n", " "))], inner - 7, true).map((row, index) => [
                    index === 0 ? span(PLAN_MARKS[entry.status], PLAN_ROLES[entry.status]) : span(" ".repeat(7)),
                    ...row,
                ]),
            );

            return withMargin("| ", "accent", [[span("Plan", "heading")], ...entries]);
        }
        default: {
            return toolRows(block, inner, options);
        }
    }
};

interface Drawn {
    hasGap: boolean;
    isUnfolded: boolean;
    rows: Span[][];
    version: number;
    width: number;
}

/** Where the view stands: at the end (it follows what arrives), or with a row of a block at its top. */
type Position = "end" | { block: number; row: number };

export interface TranscriptWindow {
    /** There are rows below the last one shown. */
    hasMore: boolean;
    rows: Span[][];
}

/** The most blocks whose rows are kept: more than any window shows, and few enough that a long session read from end to end stays small. */
const MAX_DRAWN = 200;

/**
 * The window on the rows of one session. It only lays out the blocks it shows (and those it passes when it moves), so the length
 * of a session costs nothing, also when the width changes and every row with it.
 */
export class TranscriptView {
    private readonly drawn = new Map<Block, Drawn>();

    private position: Position = "end";

    public toEnd(): void {
        this.position = "end";
    }

    public toStart(blocks: ReadonlyArray<Block>): void {
        this.position = blocks[0] ? { block: blocks[0].id, row: 0 } : "end";
    }

    /** Moves the window by `rows` (up is negative) and stays inside the text. */
    public scroll(blocks: ReadonlyArray<Block>, rows: number, width: number, height: number, options: TranscriptOptions): void {
        let { index, row } = this.top(blocks, width, height, options);

        row += rows;

        while (row < 0 && index > 0) {
            index -= 1;
            row += this.rowsOf(blocks, index, width, options).length;
        }

        while (index < blocks.length - 1 && row >= this.rowsOf(blocks, index, width, options).length) {
            row -= this.rowsOf(blocks, index, width, options).length;
            index += 1;
        }

        const block = blocks[index];

        this.position = block ? { block: block.id, row: Math.max(0, row) } : "end";

        if (!this.window(blocks, width, height, options).hasMore) {
            this.position = "end";
        }
    }

    public window(blocks: ReadonlyArray<Block>, width: number, height: number, options: TranscriptOptions): TranscriptWindow {
        const { index, row } = this.top(blocks, width, height, options);
        const rows = this.collect(blocks, index, row, height + 1, width, options);

        return { hasMore: rows.length > height, rows: rows.slice(0, height) };
    }

    /** Up to `count` rows from a row of the block at `index` on. */
    private collect(blocks: ReadonlyArray<Block>, index: number, row: number, count: number, width: number, options: TranscriptOptions): Span[][] {
        const rows: Span[][] = [];

        for (let at = index; at < blocks.length && rows.length < count; at += 1) {
            const from = at === index ? row : 0;

            rows.push(...this.rowsOf(blocks, at, width, options).slice(from, from + count - rows.length));
        }

        return rows;
    }

    /** Where the first row of the window is: never so far down that rows stay empty while there is text above. */
    private top(blocks: ReadonlyArray<Block>, width: number, height: number, options: TranscriptOptions): { index: number; row: number } {
        const { position } = this;

        if (position !== "end") {
            // The block may be gone (the oldest go first): then the window stands at the oldest one left.
            const at = blocks.findIndex((block) => block.id === position.block);
            const index = Math.max(0, at);
            const last = Math.max(0, this.rowsOf(blocks, index, width, options).length - 1);
            const row = at === -1 ? 0 : Math.min(position.row, last);

            if (this.collect(blocks, index, row, height, width, options).length === height) {
                return { index, row };
            }
        }

        let index = blocks.length;
        let above = 0;

        while (index > 0 && above < height) {
            index -= 1;
            above += this.rowsOf(blocks, index, width, options).length;
        }

        return { index, row: Math.max(0, above - height) };
    }

    /** The rows of the block at `index`, after an empty row that parts it from the one before (tools stand together). */
    private rowsOf(blocks: ReadonlyArray<Block>, index: number, width: number, options: TranscriptOptions): Span[][] {
        const block = blocks[index];

        if (!block) {
            return [];
        }

        const before = blocks[index - 1];
        const hasGap = before !== undefined && !(block.kind === "tool" && before.kind === "tool");
        const known = this.drawn.get(block);

        if (known && known.version === block.version && known.width === width && known.isUnfolded === options.isUnfolded && known.hasGap === hasGap) {
            return known.rows;
        }

        const rows = [...(hasGap ? [[]] : []), ...blockRows(block, width, options)];

        // The one drawn longest ago goes first.
        this.drawn.delete(block);

        if (this.drawn.size >= MAX_DRAWN) {
            const [oldest] = this.drawn.keys();

            if (oldest) {
                this.drawn.delete(oldest);
            }
        }

        this.drawn.set(block, { hasGap, isUnfolded: options.isUnfolded, rows, version: block.version, width });

        return rows;
    }
}
