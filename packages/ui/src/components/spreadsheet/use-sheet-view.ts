import { useLingui } from "@lingui/react/macro";
import { useCallback, useDeferredValue, useMemo, useState } from "react";

import type { ColumnShape } from "./column-shape";
import { columnShape, isEmpty, numberOf } from "./column-shape";

/** One row's cells, by column position. */
export type SheetRow = ReadonlyArray<unknown>;

/** A column is its position: two of them can have the same name, or none. */
export interface SheetColumn extends ColumnShape {
    index: number;
    label: string;
}

export interface SortConfig {
    column: number;
    direction: "asc" | "desc";
}

/** Sorted by one column: empty cells first, numbers by value where the column is numbers, everything else as text (`v1.9` before `v1.10`). */
const sorted = (rows: ReadonlyArray<SheetRow>, { decimal, index, numeric }: SheetColumn, direction: SortConfig["direction"], locale: string): SheetRow[] => {
    const collator = new Intl.Collator(locale, { numeric: true });
    const sign = direction === "asc" ? 1 : -1;
    const keyOf = (cell: unknown): number | string | undefined => {
        if (isEmpty(cell)) {
            return undefined;
        }

        if (!numeric) {
            return String(cell);
        }

        return typeof cell === "number" ? cell : numberOf(String(cell), decimal);
    };
    const keyed = rows.map((row) => {
        return { key: keyOf(row[index]), row };
    });

    return keyed
        .toSorted((left, right) => {
            if (left.key === undefined || right.key === undefined) {
                return sign * (Number(left.key !== undefined) - Number(right.key !== undefined));
            }

            return (
                sign *
                (typeof left.key === "number" && typeof right.key === "number" ? left.key - right.key : collator.compare(String(left.key), String(right.key)))
            );
        })
        .map(({ row }) => row);
};

interface SheetViewOptions {
    columnFallback?: (index: number) => string;
    /** The sheet is still being written: which columns are numbers is decided once it is whole, not at every piece. */
    isGrowing?: boolean;
}

/** The search, the sorting and the column choice over one sheet, for every viewer that shows it as a table. */
export const useSheetView = (headers: ReadonlyArray<string>, rows: ReadonlyArray<SheetRow>, { columnFallback, isGrowing = false }: SheetViewOptions = {}) => {
    const { i18n, t } = useLingui();
    const [searchTerm, setSearchTerm] = useState("");
    const [sort, setSort] = useState<SortConfig | null>(null);
    const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
    // Typing stays ahead of the filter over a long table.
    const term = useDeferredValue(searchTerm).toLowerCase();

    const columns = useMemo(() => {
        // A row can be longer than the header: its cells get columns of their own.
        const width = rows.reduce((widest, row) => Math.max(widest, row.findLastIndex((cell) => !isEmpty(cell)) + 1), headers.length);

        return Array.from({ length: width }, (_, position): SheetColumn => {
            const header = headers[position] ?? "";
            const index = position + 1;
            const label = header.trim() === "" ? (columnFallback?.(index) ?? t`Column ${index}`) : header;

            return {
                ...columnShape(
                    label,
                    rows.map((row) => row[position]),
                    !isGrowing,
                ),
                index: position,
                label,
            };
        });
    }, [columnFallback, headers, isGrowing, rows, t]);
    const visible = useMemo(() => columns.filter(({ index }) => !hidden.has(index)), [columns, hidden]);

    // One text a row, built once and only when something is searched: a match in a hidden column would be a row shown for no reason in sight.
    const isSearching = term !== "";
    const texts = useMemo(
        () =>
            isSearching
                ? rows.map((row) =>
                      visible
                          .map(({ index }) => (row[index] == null ? "" : String(row[index])))
                          .join("\n")
                          .toLowerCase(),
                  )
                : [],
        [isSearching, rows, visible],
    );
    const shown = useMemo(() => {
        const found = isSearching ? rows.filter((_, index) => texts[index]?.includes(term)) : rows;
        const by = sort === null ? undefined : columns[sort.column];

        return sort === null || by === undefined ? found : sorted(found, by, sort.direction, i18n.locale);
    }, [columns, i18n.locale, isSearching, rows, sort, term, texts]);

    return {
        clearSearch: useCallback(() => setSearchTerm(""), []),
        columns,
        hidden,
        reset: useCallback(() => {
            setHidden(new Set());
            setSort(null);
        }, []),
        searchTerm,
        setSearchTerm,
        shown,
        sort,

        /** Ascending, then descending, then as the sheet has it. */
        sortBy: useCallback(
            (column: number) =>
                setSort((current) => {
                    if (current?.column !== column) {
                        return { column, direction: "asc" };
                    }

                    return current.direction === "asc" ? { column, direction: "desc" } : null;
                }),
            [],
        ),
        term,
        toggleColumn: useCallback(
            (column: number) =>
                setHidden((current) => {
                    const next = new Set(current);

                    if (!next.delete(column)) {
                        next.add(column);
                    }

                    return next;
                }),
            [],
        ),
        visible,
    };
};
