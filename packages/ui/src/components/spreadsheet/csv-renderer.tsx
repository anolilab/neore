import { Plural, useLingui } from "@lingui/react/macro";
import { FunnelIcon, MagnifyingGlassIcon, TableIcon } from "@phosphor-icons/react";
import { Button } from "@ui/components/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from "@ui/components/dropdown-menu";
import { Input } from "@ui/components/input";
import { ToggleGroup, ToggleGroupItem } from "@ui/components/toggle-group";
import { MAX_FETCHED_TEXT_BYTES } from "@ui/hooks/use-fetched-text";
import cn from "@ui/utils/cn";
import { useMemo, useState } from "react";

import type { DelimitedLimits } from "../file-renderers/delimited-columns";
import { MAX_DELIMITED_ROWS, parseDelimited } from "../file-renderers/delimited-columns";
import CsvSource from "./csv-source";
import type { CsvTableLabels } from "./csv-table";
import { CsvTable } from "./csv-table";
import { useSheetView } from "./use-sheet-view";

type CsvView = "source" | "table";

interface CsvRendererLabels extends CsvTableLabels {
    /** Columns button (default: "Columns") */
    columns?: string;
    /** Empty state description (default: "This CSV file appears to be empty or invalid.") */
    noDataDescription?: string;
    /** Empty state heading (default: "No Data") */
    noDataTitle?: string;
    /** Search input placeholder (default: "Search data...") */
    searchPlaceholder?: string;
    /** Column visibility dropdown title (default: "Show/Hide Columns") */
    showHideColumns?: string;
    /** Toolbar title (default: "CSV Data") */
    title?: string;
}

interface CsvRendererProps {
    className?: string;
    content: string;
    /** The field delimiter. Detected from the content when omitted. */
    delimiter?: string;
    /** `content` is still being written (`useSheetView`). */
    isGrowing?: boolean;
    /** Override labels for i18n */
    labels?: CsvRendererLabels;
    /** How much of `content` the table reads: the footer says when there is more, and the Source view has all of it. */
    limits?: DelimitedLimits;
}

/** A column costs a header cell and a cell per row, and a file can have hundreds of thousands. */
const LIMITS: DelimitedLimits = { maxChars: MAX_FETCHED_TEXT_BYTES, maxColumns: 50, maxRows: MAX_DELIMITED_ROWS };

/**
 * A delimited text of any size as a table with search, sorting and column choice, or as it is (Table / Source). The footer counts what is
 * shown and says what is not.
 */
const CsvRenderer = ({ className, content, delimiter, isGrowing, labels, limits = LIMITS }: CsvRendererProps) => {
    const { i18n, t } = useLingui();
    const [view, setView] = useState<CsvView>("table");
    const { cutColumns, cutRows, headers, rows } = useMemo(() => parseDelimited(content, limits, delimiter), [content, delimiter, limits]);
    const { clearSearch, columns, hidden, searchTerm, setSearchTerm, shown, sort, sortBy, term, toggleColumn, visible } = useSheetView(headers, rows, {
        isGrowing,
    });

    if (columns.length === 0) {
        return (
            <div className={cn("flex size-full items-center justify-center", className)}>
                <div className="space-y-4 text-center">
                    <div className="bg-muted mx-auto flex size-16 items-center justify-center rounded-full">
                        <TableIcon aria-hidden className="text-muted-foreground size-8" />
                    </div>
                    <div>
                        <h3 className="text-foreground text-lg font-medium">{labels?.noDataTitle ?? t`No Data`}</h3>
                        <p className="text-muted-foreground text-sm">{labels?.noDataDescription ?? t`This CSV file appears to be empty or invalid.`}</p>
                    </div>
                </div>
            </div>
        );
    }

    const title = labels?.title ?? t`CSV Data`;
    const rowCount = shown.length;
    const columnCount = visible.length;
    const allRows = rows.length.toLocaleString(i18n.locale);

    return (
        <div className={cn("bg-background flex size-full flex-col", className)}>
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
                <h3 className="text-foreground min-w-24 flex-1 truncate text-sm font-medium" title={title}>
                    {title}
                </h3>
                {view === "table" && (
                    <>
                        <div className="relative w-40">
                            <MagnifyingGlassIcon aria-hidden className="text-muted-foreground absolute start-2 top-1/2 size-3.5 -translate-y-1/2" />
                            <Input
                                aria-label={labels?.searchPlaceholder ?? t`Search data...`}
                                className="ps-4 sm:text-xs"
                                onChange={(event) => setSearchTerm((event.target as HTMLInputElement).value)}
                                placeholder={labels?.searchPlaceholder ?? t`Search data...`}
                                size="sm"
                                value={searchTerm}
                            />
                        </div>
                        <DropdownMenu>
                            <DropdownMenuTrigger render={<Button size="sm" variant="ghost" />}>
                                <FunnelIcon aria-hidden className="size-3.5" />
                                {labels?.columns ?? t`Columns`}
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="max-h-80 w-48">
                                <div className="px-2 py-1.5 text-sm font-medium">{labels?.showHideColumns ?? t`Show/Hide Columns`}</div>
                                <DropdownMenuSeparator />
                                {columns.map(({ index, label }) => (
                                    <DropdownMenuCheckboxItem checked={!hidden.has(index)} key={index} onCheckedChange={() => toggleColumn(index)}>
                                        {label}
                                    </DropdownMenuCheckboxItem>
                                ))}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </>
                )}
                <ToggleGroup
                    aria-label={t`Show as`}
                    className="bg-muted p-0.5"
                    onValueChange={(value) => {
                        // Pressing the view that is on leaves it on.
                        const next = value?.[0];

                        if (next !== undefined) {
                            setView(next as CsvView);
                        }
                    }}
                    size="sm"
                    spacing={1}
                    value={[view]}
                >
                    <ToggleGroupItem className="data-pressed:bg-background h-6 px-2 text-xs data-pressed:shadow-xs" value="table">
                        {t`Table`}
                    </ToggleGroupItem>
                    <ToggleGroupItem className="data-pressed:bg-background h-6 px-2 text-xs data-pressed:shadow-xs" value="source">
                        {t({ context: "the text of a file, beside its table", message: "Source" })}
                    </ToggleGroupItem>
                </ToggleGroup>
            </div>
            <div className="min-h-0 flex-1">
                {view === "table" ? (
                    <CsvTable
                        columns={visible}
                        label={title}
                        labels={labels}
                        onClearSearch={clearSearch}
                        onSort={sortBy}
                        rows={shown}
                        searchTerm={term}
                        sort={sort}
                    />
                ) : (
                    <CsvSource content={content} label={t`Source of ${title}`} />
                )}
            </div>
            <p className="text-muted-foreground shrink-0 border-t px-3 py-1.5 text-xs tabular-nums" role="status">
                <Plural one="# row" other="# rows" value={rowCount} />
                {rowCount < rows.length && ` ${t`(filtered from ${allRows})`}`}
                {" · "}
                <Plural one="# column" other="# columns" value={columnCount} />
                {cutRows && ` · ${t`Only the first ${allRows} rows are shown.`}`}
                {cutColumns > 0 && (
                    <>
                        {" · "}
                        <Plural one="+# more column is not shown." other="+# more columns are not shown." value={cutColumns} />
                    </>
                )}
            </p>
        </div>
    );
};

export { CsvRenderer, type CsvRendererLabels, type CsvRendererProps };
