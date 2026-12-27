import { useLingui } from "@lingui/react/macro";
import { ArrowsDownUpIcon, CaretDownIcon, CaretUpIcon } from "@phosphor-icons/react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Button } from "@ui/components/button";
import { Popover, PopoverContent, PopoverTitle } from "@ui/components/popover";
import cn from "@ui/utils/cn";
import { formatNumber } from "@ui/utils/locale-format";
import { memo, useRef, useState } from "react";

import { widthOf } from "./column-shape";
import type { SheetColumn, SheetRow, SortConfig } from "./use-sheet-view";

interface CsvTableLabels {
    /** Boolean false display (default: "No") */
    booleanFalse?: string;
    /** Boolean true display (default: "Yes") */
    booleanTrue?: string;
    /** Clear search button (default: "Clear search") */
    clearSearch?: string;
    /** Empty search state message. Receives the search term. (default: (term) => `No results found for "${term}"`) */
    noResultsFor?: (searchTerm: string) => string;
}

interface CsvTableProps {
    className?: string;
    /** The columns shown. Each reads its own position of a row. */
    columns: ReadonlyArray<SheetColumn>;
    /** Where `rows` starts, for a table that shows one page of `rowCount` rows. */
    firstRow?: number;
    /** Names the table for a screen reader. */
    label?: string;
    labels?: CsvTableLabels;
    onClearSearch?: () => void;
    onSort: (column: number) => void;
    /** Rows there are, when `rows` is one page of them. */
    rowCount?: number;
    rows: ReadonlyArray<SheetRow>;
    searchTerm?: string;
    sort: SortConfig | null;
}

const formatCellValue = (value: unknown, locale: string, booleanTrue: string, booleanFalse: string): string => {
    if (value == null) {
        return "";
    }

    if (typeof value === "number") {
        return formatNumber(value, locale);
    }

    if (typeof value === "boolean") {
        return value ? booleanTrue : booleanFalse;
    }

    return String(value);
};

const LINE_BREAK = /[\r\n]/u;
const ARIA_SORT = { asc: "ascending", desc: "descending", none: "none" } as const;

const SortIcon = ({ direction }: { direction: SortConfig["direction"] | undefined }) => {
    if (direction === undefined) {
        return <ArrowsDownUpIcon aria-hidden className="text-muted-foreground size-3" />;
    }

    const Icon = direction === "asc" ? CaretUpIcon : CaretDownIcon;

    return <Icon aria-hidden className="text-primary-text size-3" />;
};

/** One row's height in px, header included. Fixed, so a long table is laid out without measuring a row. */
const ROW_HEIGHT = 29;
const OVERSCAN_ROWS = 12;
/** Room beside a column's text: the padding, and the sort icon in the header. */
const COLUMN_PADDING_PX = 40;
/** What is drawn before the box is measured. */
const FIRST_RECT = { height: 600, width: 800 };

/** A row that stands for `height` px of rows not drawn. */
const Spacer = ({ columns, height }: { columns: number; height: number }) =>
    height > 0 && (
        <tr aria-hidden="true">
            {/* eslint-disable-next-line jsx-a11y/control-has-associated-label -- an empty cell that only holds the height, hidden from a screen reader */}
            <td colSpan={columns} style={{ height, padding: 0 }} />
        </tr>
    );

/** A table that scrolls in its own box. Only the rows in view are drawn, so its length costs nothing to show. */
const CsvTable = memo(({ className, columns, firstRow = 0, label, labels, onClearSearch, onSort, rowCount, rows, searchTerm, sort }: CsvTableProps) => {
    const { i18n, t } = useLingui();
    const boxRef = useRef<HTMLDivElement>(null);
    // The cell whose whole text is shown, where the column is too narrow for it.
    const [opened, setOpened] = useState<{ cell: HTMLElement; label: string; text: string } | null>(null);
    // Apart from what is shown, which stays while the popover fades out.
    const [isOpen, setIsOpen] = useState(false);
    const view = useVirtualizer({
        count: rows.length,
        estimateSize: () => ROW_HEIGHT,
        getScrollElement: () => boxRef.current,
        initialRect: FIRST_RECT,
        overscan: OVERSCAN_ROWS,
    });
    const shown = view.getVirtualItems();
    const above = shown[0]?.start ?? 0;
    const below = view.getTotalSize() - (shown.at(-1)?.end ?? 0);

    const sortOf = (column: number): SortConfig["direction"] | undefined => (sort?.column === column ? sort.direction : undefined);

    return (
        // Focusable, so the keyboard scrolls it: few of its rows have anything that takes focus.
        <div
            aria-label={label ?? t`Table`}
            className={cn("focus-visible:ring-ring size-full overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset", className)}
            ref={boxRef}
            role="region"
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll box without a focusable child is out of the keyboard's reach
            tabIndex={0}
        >
            {/* As wide as its columns, not as its box: numbers stay beside what they belong to. */}
            <table
                aria-rowcount={(rowCount ?? rows.length) + 1}
                className="table-fixed border-separate border-spacing-0 text-[13px]"
                style={{ width: `calc(${String(columns.reduce((sum, { widthCh }) => sum + widthCh, 0))}ch + ${String(columns.length * COLUMN_PADDING_PX)}px)` }}
            >
                <colgroup>
                    {columns.map(({ index, widthCh }) => (
                        <col key={index} style={{ width: `calc(${String(widthCh)}ch + ${String(COLUMN_PADDING_PX)}px)` }} />
                    ))}
                </colgroup>
                <thead>
                    <tr aria-rowindex={1}>
                        {columns.map(({ index, label: header, numeric }) => (
                            <th
                                aria-sort={ARIA_SORT[sortOf(index) ?? "none"]}
                                className="bg-background border-border/50 sticky top-0 z-10 border-b px-3 py-0 font-medium"
                                key={index}
                                scope="col"
                                style={{ height: ROW_HEIGHT }}
                            >
                                <button
                                    className={cn(
                                        "group hover:text-primary-text focus-visible:ring-ring flex w-full items-center gap-1.5 rounded-sm outline-none focus-visible:ring-2",
                                        numeric && "flex-row-reverse",
                                    )}
                                    onClick={() => onSort(index)}
                                    title={header}
                                    type="button"
                                >
                                    <span className="truncate">{header}</span>
                                    <span
                                        className={cn(
                                            "shrink-0 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100",
                                            sort?.column === index && "opacity-100",
                                        )}
                                    >
                                        <SortIcon direction={sortOf(index)} />
                                    </span>
                                </button>
                            </th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    <Spacer columns={columns.length} height={above} />
                    {shown.map(({ index: rowIndex }) => (
                        <tr aria-rowindex={firstRow + rowIndex + 2} className="hover:bg-muted/50" key={rowIndex} style={{ height: ROW_HEIGHT }}>
                            {columns.map(({ index, label: header, numeric, widthCh }) => {
                                const text = formatCellValue(
                                    rows[rowIndex]?.[index],
                                    i18n.locale,
                                    labels?.booleanTrue ?? t`Yes`,
                                    labels?.booleanFalse ?? t`No`,
                                );

                                return (
                                    <td className={cn("truncate px-3 py-0", numeric && "text-end tabular-nums")} key={index} title={text}>
                                        {widthOf(text) > widthCh || LINE_BREAK.test(text) ? (
                                            <button
                                                aria-haspopup="dialog"
                                                className="hover:text-primary-text focus-visible:ring-ring block w-full truncate rounded-sm text-start outline-none focus-visible:ring-2"
                                                onClick={({ currentTarget }) => {
                                                    setOpened({ cell: currentTarget, label: header, text });
                                                    setIsOpen(true);
                                                }}
                                                type="button"
                                            >
                                                {text}
                                            </button>
                                        ) : (
                                            text
                                        )}
                                    </td>
                                );
                            })}
                        </tr>
                    ))}
                    <Spacer columns={columns.length} height={below} />
                </tbody>
            </table>
            {rows.length === 0 && searchTerm && (
                <div className="text-muted-foreground space-y-2 py-8 text-center text-sm">
                    <p>{labels?.noResultsFor ? labels.noResultsFor(searchTerm) : t`No results found for “${searchTerm}”`}</p>
                    {onClearSearch && (
                        <Button onClick={onClearSearch} size="sm" variant="outline">
                            {labels?.clearSearch ?? t`Clear search`}
                        </Button>
                    )}
                </div>
            )}
            <Popover onOpenChange={setIsOpen} open={isOpen}>
                <PopoverContent align="start" anchor={opened?.cell} className="w-96 max-w-[90vw]">
                    <PopoverTitle>{opened?.label}</PopoverTitle>
                    <p className="max-h-64 overflow-auto text-[13px] break-words whitespace-pre-wrap">{opened?.text}</p>
                </PopoverContent>
            </Popover>
        </div>
    );
});

CsvTable.displayName = "CsvTable";

export { CsvTable, type CsvTableLabels, type CsvTableProps };
