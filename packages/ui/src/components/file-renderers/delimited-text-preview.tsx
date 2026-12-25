"use client";

/**
 * CSV / TSV preview — code-split, lazy-loaded. Loads the file and shows it with
 * the spreadsheet table (`CsvRenderer`), which detects the delimiter itself
 * unless the name says `.tsv`.
 * Only the first 50 columns are shown, and a file over 1 MB is not read at all
 * (the download card shows).
 *
 * NOT exported from the barrel index. Import directly:
 *
 * ```tsx
 * const DelimitedTextPreview = lazy(() => import("@neore/ui/components/file-renderers/delimited-text-preview"));
 * ```
 */

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { memo } from "react";

import { CsvRenderer } from "../spreadsheet/csv-renderer";
import { delimiterForFilename, exceedsRowLimit, MAX_DELIMITED_ROWS } from "./delimited-columns";
import { FetchedTextPreview } from "./fetched-text-preview";

export interface DelimitedTextPreviewProps {
    className?: string;
    filename?: string;
    url: string;
}

const DelimitedTextPreview: FC<DelimitedTextPreviewProps> = memo(({ className, filename, url }) => {
    const { t } = useLingui();
    const refusal = (text: string): string | undefined =>
        exceedsRowLimit(text, MAX_DELIMITED_ROWS, delimiterForFilename(filename)) ? t`Too many rows to preview · Click to download` : undefined;

    return (
        <FetchedTextPreview className={className} fallbackName={t`Table`} filename={filename} refusal={refusal} url={url}>
            {/* A .tsv is tab-separated; anything else is detected from the content. */}
            {(text) => <CsvRenderer className="h-[420px]" content={text} delimiter={delimiterForFilename(filename)} labels={{ title: filename || t`Table` }} />}
        </FetchedTextPreview>
    );
});

DelimitedTextPreview.displayName = "DelimitedTextPreview";

export default DelimitedTextPreview;
