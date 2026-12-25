/**
 * Styled lines, and the only place that turns them into bytes for the terminal. A `Span` is text with a role; what a role
 * looks like depends on the terminal (no colour, 16 colours, 256 colours on a dark or a light background). Every role is
 * told apart by words or marks too: colour never carries anything alone.
 */
import type { Cell } from "./text";
import { cells } from "./text";

export type Role = "accent" | "added" | "bad" | "code" | "dim" | "good" | "heading" | "plain" | "removed" | "reverse" | "strong" | "warn";

export interface Span {
    role: Role;
    text: string;
}

export type Line = ReadonlyArray<Span>;

export const span = (text: string, role: Role = "plain"): Span => {
    return { role, text };
};

export type ColorLevel = "16" | "256" | "none";
export type Background = "dark" | "light" | "unknown";

export interface Theme {
    background: Background;
    level: ColorLevel;
}

/** `NO_COLOR` switches colour off (bold and reverse are colours too, for a person who sets it); else what `TERM` and `COLORTERM` say. */
export const colorLevel = (env: NodeJS.ProcessEnv, isEnabled: boolean): ColorLevel => {
    if (!isEnabled) {
        return "none";
    }

    const term = env["TERM"] ?? "";

    return term.includes("256") || env["COLORTERM"] !== undefined || env["WT_SESSION"] !== undefined ? "256" : "16";
};

/**
 * The 16 colours are the person's own palette, which they chose for their background, so the plain table only uses the ones
 * that read on both. The 256 colours are fixed, so they are used only once the terminal has said what its background is.
 */
const PALETTE: Record<Role, string> = {
    accent: "36",
    added: "32",
    bad: "1;31",
    code: "36",
    dim: "2",
    good: "32",
    heading: "1",
    plain: "",
    removed: "31",
    reverse: "7",
    strong: "1",
    warn: "1;35",
};

const ON_DARK: Partial<Record<Role, string>> = {
    accent: "38;5;80",
    added: "38;5;114",
    bad: "1;38;5;210",
    code: "38;5;152",
    dim: "38;5;246",
    good: "38;5;114",
    removed: "38;5;210",
    warn: "1;38;5;215",
};

const ON_LIGHT: Partial<Record<Role, string>> = {
    accent: "38;5;24",
    added: "38;5;22",
    bad: "1;38;5;124",
    code: "38;5;24",
    dim: "38;5;241",
    good: "38;5;22",
    removed: "38;5;124",
    warn: "1;38;5;94",
};

const codeOf = (role: Role, { background, level }: Theme): string => {
    if (level === "none") {
        return "";
    }

    const fixed = background === "dark" ? ON_DARK : ON_LIGHT;

    return (level === "256" && background !== "unknown" ? fixed[role] : undefined) ?? PALETTE[role];
};

/** Nothing that is not a visible character may leave through here, whoever wrote it. The callers clean their text; this holds when one forgets. */
const UNPRINTABLE = /[\p{Cc}\p{Cs}\u{61C}\u{200E}\u{200F}\u{2028}-\u{202E}\u{2066}-\u{2069}]/gu;

const printable = (text: string): string => text.replaceAll("\t", " ").replaceAll(UNPRINTABLE, "\u{FFFD}");

/** What of `line` fits in `width` cells, as it is drawn: the callers wrap before, so what is cut here is what a caller got wrong. */
const drawn = (line: Line, width: number): Span[] => {
    const spans: Span[] = [];
    let room = width;

    for (const { role, text } of line) {
        const row = cells(printable(text));
        let part = "";

        for (const cell of row) {
            if (cell.width > room) {
                room = 0;
                break;
            }

            room -= cell.width;
            part += cell.text;
        }

        spans.push({ role, text: part });

        if (room <= 0) {
            break;
        }
    }

    return spans;
};

const textOf = (line: Line): string => line.map(({ text }) => text).join("");

/** Whether `line` is drawn exactly as it stands in `width` cells: no character replaced, added or cut. */
export const isDrawnWhole = (line: Line, width: number): boolean => textOf(drawn(line, width)) === textOf(line);

/** One screen row as bytes: at most `width` cells, with no movement and no line break, and the style reset at its end. */
export const encodeLine = (line: Line, width: number, theme: Theme): string =>
    drawn(line, width)
        .map(({ role, text }) => {
            const code = codeOf(role, theme);

            return code === "" || text === "" ? text : `\u{1B}[${code}m${text}\u{1B}[0m`;
        })
        .join("");

interface StyledCell extends Cell {
    role: Role;
}

const spansOf = (row: ReadonlyArray<StyledCell>): Span[] => {
    const spans: Span[] = [];

    for (const cell of row) {
        const last = spans.at(-1);

        if (last?.role === cell.role) {
            last.text += cell.text;
        } else {
            spans.push({ role: cell.role, text: cell.text });
        }
    }

    return spans;
};

const rowWidth = (row: ReadonlyArray<StyledCell>): number => row.reduce((sum, cell) => sum + cell.width, 0);

/**
 * `line` in rows of at most `width` cells. By words it breaks at the last space of a row and drops that space; otherwise (code,
 * tool output, anything whose spaces matter) exactly at the edge, and every character is kept.
 */
export const wrap = (line: Line, width: number, isByWords = false, measure: (text: string) => Cell[] = cells): Span[][] => {
    const limit = Math.max(2, width);
    const rows: Span[][] = [];
    let row: StyledCell[] = [];
    let used = 0;
    let lastSpace = -1;

    for (const { role, text } of line) {
        for (const cell of measure(text)) {
            if (used + cell.width > limit) {
                if (isByWords && cell.text === " ") {
                    rows.push(spansOf(row));
                    row = [];
                    used = 0;
                    lastSpace = -1;

                    continue;
                }

                const cut = isByWords && lastSpace > 0 ? lastSpace : row.length;

                rows.push(spansOf(row.slice(0, cut)));
                row = row.slice(isByWords && lastSpace > 0 ? cut + 1 : cut);
                used = rowWidth(row);
                lastSpace = -1;
            }

            if (cell.text === " ") {
                lastSpace = row.length;
            }

            row.push({ ...cell, role });
            used += cell.width;
        }
    }

    rows.push(spansOf(row));

    return rows;
};
