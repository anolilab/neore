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

export const MARGIN = 2;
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
    const changes = block.changes.flatMap(({ newText, oldText }) => {
        const shown = { newText: readable(newText, options), oldText: readable(oldText, options) };

        return changeLines(shown);
    });

    if (changes.length > 0) {
        const edited = lines(changes.join("\n"), width - 2, diffRole);

        rows.push(...fold(indented(edited), options.isUnfolded));
    }

    // What the tool of an edit answers is a short word about it: shown only when it failed.
    if (block.output !== "" && (changes.length === 0 || block.status === "failed")) {
        const printed = lines(trimLines(readable(block.output, options)), width - 2, () => "dim");

        rows.push(...fold(indented(printed), options.isUnfolded));
    }

    return withMargin(": ", "dim", rows);
};

const PLAN_MARKS = { done: "[done] ", now: "[now]  ", todo: "[todo] " } as const;
const PLAN_ROLES = { done: "good", now: "accent", todo: "dim" } as const;

/** One block in rows of `width` cells, margin included. */
export const blockRows = (block: Block, width: number, options: TranscriptOptions): Span[][] => {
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
    /** Rows below the last one shown. */
    below: number;
    rows: Span[][];
}

/** The rows of one session, drawn once per change, and the window on them. */
export class TranscriptView {
    private readonly drawn = new WeakMap<Block, Drawn>();

    private position: Position = "end";

    public get isFollowing(): boolean {
        return this.position === "end";
    }

    public toEnd(): void {
        this.position = "end";
    }

    /** Moves the window by `rows` (up is negative) and stays inside the text. */
    public scroll(blocks: ReadonlyArray<Block>, rows: number, width: number, height: number, options: TranscriptOptions): void {
        const heights = blocks.map((_, index) => this.rowsOf(blocks, index, width, options).length);
        const total = heights.reduce((sum, size) => sum + size, 0);
        const last = Math.max(0, total - height);
        const top = Math.max(0, Math.min(last, this.top(blocks, heights, last) + rows));

        if (top >= last) {
            this.position = "end";

            return;
        }

        let before = 0;

        for (const [index, block] of blocks.entries()) {
            const size = heights[index] ?? 0;

            if (top < before + size) {
                this.position = { block: block.id, row: top - before };

                return;
            }

            before += size;
        }
    }

    public window(blocks: ReadonlyArray<Block>, width: number, height: number, options: TranscriptOptions): TranscriptWindow {
        const heights = blocks.map((_, index) => this.rowsOf(blocks, index, width, options).length);
        const total = heights.reduce((sum, size) => sum + size, 0);
        const last = Math.max(0, total - height);
        const top = this.top(blocks, heights, last);
        const rows: Span[][] = [];
        let before = 0;

        for (const [index, size] of heights.entries()) {
            if (before + size > top && before < top + height) {
                rows.push(...this.rowsOf(blocks, index, width, options).slice(Math.max(0, top - before), top + height - before));
            }

            before += size;
        }

        return { below: Math.max(0, total - top - height), rows };
    }

    private top(blocks: ReadonlyArray<Block>, heights: ReadonlyArray<number>, last: number): number {
        const { position } = this;

        if (position === "end") {
            return last;
        }

        const at = blocks.findIndex((block) => block.id === position.block);
        const before = heights.slice(0, Math.max(0, at)).reduce((sum, size) => sum + size, 0);

        // The block may be gone (the oldest go first): then the window stands at the oldest one left.
        return Math.min(last, at === -1 ? 0 : before + Math.min(position.row, Math.max(0, (heights[at] ?? 1) - 1)));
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

        this.drawn.set(block, { hasGap, isUnfolded: options.isUnfolded, rows, version: block.version, width });

        return rows;
    }
}
