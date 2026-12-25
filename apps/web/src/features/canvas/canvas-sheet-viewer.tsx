"use client";

/**
 * Canvas Sheet Viewer - Shows a sheet's CSV as a table to read, or as its text.
 */

import { useLingui } from "@lingui/react/macro";
import { CsvRenderer } from "@neore/ui/components/spreadsheet/csv-renderer";
import type { FC } from "react";
import { startTransition, useEffect, useRef, useState } from "react";

/** The least time between two readings of a sheet that is being written: each reads all of it again. */
const READ_EVERY_MS = 400;

interface CanvasSheetViewerProps {
    className?: string;
    content: string;
    /** An agent is writing the sheet. */
    isStreaming?: boolean;
    title?: string;
}

/** `content` as it was at most {@link READ_EVERY_MS} ago. It grows piece by piece while an agent writes it. */
const usePaced = (content: string): string => {
    const [read, setRead] = useState(content);
    const readAt = useRef(0);

    useEffect(() => {
        if (content === read) {
            return undefined;
        }

        const timer = setTimeout(
            () => {
                readAt.current = Date.now();
                startTransition(() => setRead(content));
            },
            Math.max(0, readAt.current + READ_EVERY_MS - Date.now()),
        );

        return () => clearTimeout(timer);
    }, [content, read]);

    return read;
};

const CanvasSheetViewer: FC<CanvasSheetViewerProps> = ({ className, content, isStreaming, title }) => {
    const { t } = useLingui();
    const text = usePaced(content);

    // A sheet's cells are parted by commas (`documents.content`), whatever they hold.
    return <CsvRenderer className={className} content={text} delimiter="," isGrowing={isStreaming} labels={{ title: title || t`Sheet` }} />;
};

CanvasSheetViewer.displayName = "CanvasSheetViewer";
export default CanvasSheetViewer;
