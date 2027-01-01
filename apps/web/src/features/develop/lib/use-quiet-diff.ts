import type { DiffLineKind, DiffPair, DiffRow } from "@neore/client-runtime";
import { changedWordsOfLines, diffRows, linesOfRow, quietDiff, quietRows, quietRuleOf } from "@neore/client-runtime";
import { useMemo, useState } from "react";

import { useDiffViewStore } from "./diff-view-store";

const NONE: ReadonlySet<number> = new Set();

/** The rows of one file's diff, without the changes that are only whitespace while the person has those hidden. */
export const useQuietDiff = <Line extends { kind: DiffLineKind | "header"; text: string }>({
    isSideBySide,
    kept = NONE,
    lines,
    pairs,
    path,
}: {
    isSideBySide: boolean;
    /** Lines that are shown as they are, by position in the patch: those something hangs off. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    kept?: ReadonlySet<number> | undefined;
    lines: ReadonlyArray<Line>;
    pairs: ReadonlyArray<DiffPair>;
    path: string | undefined;
}) => {
    const isOn = useDiffViewStore((state) => state.hideWhitespace);
    const [asked, setAsked] = useState<{ hunks: ReadonlySet<number>; lines: ReadonlyArray<Line> } | null>(null);

    // What was shown is for this patch, and for as long as the choice stands: turned on again, it hides all of it.
    if (asked !== null && (!isOn || asked.lines !== lines)) {
        setAsked(null);
    }

    const shown = asked?.lines === lines ? asked.hunks : NONE;
    const quiet = useMemo(
        () => (isOn ? quietDiff(lines, pairs, { kept, rule: quietRuleOf(path), shown }) : undefined),
        [isOn, kept, lines, pairs, path, shown],
    );
    const rows = useMemo(() => {
        if (quiet === undefined) {
            return diffRows(lines, isSideBySide ? pairs : undefined);
        }

        const all = quietRows(lines, quiet.pairs, isSideBySide);

        // The note over the diff says it for the whole file.
        return quiet.isAll ? all.filter((row) => row.kind === "line") : all;
    }, [isSideBySide, lines, pairs, quiet]);
    const changed = useMemo(
        () => changedWordsOfLines(lines, quiet === undefined ? pairs : quiet.pairs.flatMap((pair) => ("folded" in pair ? [] : [pair]))),
        [lines, pairs, quiet],
    );
    const drawn = useMemo(() => (quiet === undefined ? undefined : new Set(rows.flatMap((row) => linesOfRow(row)))), [quiet, rows]);
    /** The new line of each row that only whitespace has changed in, as one that did not change. */
    const unchanged = useMemo(
        () =>
            new Map(
                rows.flatMap((row) => {
                    const line = row.kind === "same" ? lines[row.new] : undefined;

                    return row.kind === "same" && line !== undefined
                        ? [[row.new, { ...line, kind: "context" as const, text: ` ${line.text.slice(1)}` }] as const]
                        : [];
                }),
            ),
        [lines, rows],
    );

    return {
        changed,
        hidden: quiet?.hidden ?? 0,
        isAll: quiet?.isAll === true,
        /** Whether a line of the patch has a row. */
        isDrawn: (at: number): boolean => drawn?.has(at) ?? true,
        isShown: shown.size > 0,
        /** A line as its row draws it. */
        lineAt: (at: number): Line => (unchanged.get(at) as Line | undefined) ?? (lines[at] as Line),
        /** Where each of `all` stands in the patch, for what cuts a large diff into blocks; `undefined` while nothing is hidden. */
        placesOf: (all: ReadonlyArray<DiffRow>): number[] | undefined =>
            quiet && all.map((row) => Math.max(0, ...(row.kind === "folded" ? [row.at] : linesOfRow(row)).map((at) => quiet.places[at] ?? 0))),
        rows,
        show: (hunk: number): void => setAsked({ hunks: new Set([...shown, hunk]), lines }),
        /** Shows all of the file, or hides it again. */
        toggle: (): void =>
            setAsked(
                quiet !== undefined && quiet.hidden > 0 ? { hunks: new Set(lines.flatMap(({ kind }, at) => (kind === "hunk" ? [at] : []))), lines } : null,
            ),
    };
};
