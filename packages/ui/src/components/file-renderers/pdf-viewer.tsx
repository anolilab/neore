"use client";

/**
 * PDF Viewer — code-split, lazy-loaded.
 * NOT exported from the barrel index. Import directly:
 *
 * ```tsx
 * const PdfViewer = lazy(() => import("@neore/ui/components/file-renderers/pdf-viewer"));
 * ```
 */

import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";

import { useLingui } from "@lingui/react/macro";
import { CaretLeftIcon, CaretRightIcon, DownloadSimpleIcon, MagnifyingGlassPlusIcon, MinusIcon, PlusIcon } from "@phosphor-icons/react";
import { isFetchableUrl, useFetchableOrigins } from "@ui/hooks/use-fetchable-origins";
import cn from "@ui/utils/cn";
import { latestPdfUrl } from "@ui/utils/pdf-preview-event";
import { pdfSaveHref } from "@ui/utils/pdf-save-href";
import { saveOnClick } from "@ui/utils/save-from-url";
import type { FC, SyntheticEvent } from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Document, Page } from "react-pdf";

import { PDF_LOAD_TIMEOUT_MS } from "./pdf-limits";
import { useSharedPdfOptions } from "./pdf-worker";

export interface PdfViewerProps {
    className?: string;

    /**
     * The document's own bytes, for a host that holds them in memory (a file read from the person's computer). pdf.js reads them
     * directly: no request is made, so the page's `connect-src` is not involved, and no save link is offered. Replaces `url`.
     */
    data?: Uint8Array;
    filename?: string;
    /** Takes the height its parent gives it, instead of a 600px document area. */
    fill?: boolean;
    /** Leaves out the save link, for a host that has its own download action (the side panel). */
    hideSave?: boolean;
    /** Ignored when `data` is given. */
    url?: string;
}

const DATA_URL = /^data:/iu;

const PdfViewer: FC<PdfViewerProps> = memo(({ className, data, filename, fill, hideSave, url: rawUrl = "" }) => {
    // Every use below takes the trimmed address, so the preview, the origin check and the save link agree on one URL.
    const url = rawUrl.trim();
    // pdf.js takes ownership of the buffer it is given and detaches it, so it gets a copy and the caller's bytes stay usable.
    const file = useMemo(() => (data === undefined ? url : { data: Uint8Array.from(data) }), [data, url]);
    const { t } = useLingui();
    const [numberPages, setNumberPages] = useState<number>(0);
    const [loadState, setLoadState] = useState<"failed" | "loaded" | "loading">("loading");
    const [pageNumber, setPageNumber] = useState(1);
    const [scale, setScale] = useState(1);
    const [containerWidth, setContainerWidth] = useState<number | undefined>(undefined);
    const containerRef = useRef<HTMLDivElement>(null);
    // A URL the page may not fetch is refused before any request, as the thumbnail refuses it.
    const origins = useFetchableOrigins();
    const refused = data === undefined && !isFetchableUrl(url, origins);
    // Like the panel's own links, the save link is offered only for a URL the page may fetch. The check runs on the
    // trimmed href the link actually navigates to, not the raw prop: whitespace the URL parser keeps can make the raw
    // string look same-origin while the link goes elsewhere.
    // Read again at each use: a signed URL can expire while the PDF stays open, and latestPdfUrl holds the newest one for the file.
    // Set when a save fails: a long-open PDF's link may have expired, and the alert says the save did not happen.
    const [saveFailed, setSaveFailed] = useState(false);
    // Each click is an attempt: only a failure of the latest one may show the alert.
    const latestAttempt = useRef(0);
    const saveTargetNow = (): string | undefined => {
        // A data URL is its own file: the remembered-URL key drops everything after a `?`, which can be part of its payload.
        const href = pdfSaveHref(DATA_URL.test(url) ? url : latestPdfUrl(url));

        return data === undefined && !hideSave && !refused && href !== undefined && isFetchableUrl(href, origins) ? href : undefined;
    };
    const saveTarget = saveTargetNow();
    const refreshSaveHref = (event: SyntheticEvent<HTMLAnchorElement>): void => {
        const href = saveTargetNow();

        if (href !== undefined) {
            event.currentTarget.href = href;
        }
    };
    // The shared pdf.js worker, taken after commit and only for a document that will load: it renders once it is there.
    const pdfOptions = useSharedPdfOptions(loadState !== "failed" && !refused);

    const loadDeadlineRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

    // Measures inactivity, not total time: every progress report restarts the deadline, so a large file still arriving is not failed.
    const armLoadDeadline = useCallback(() => {
        clearTimeout(loadDeadlineRef.current);
        loadDeadlineRef.current = setTimeout(() => {
            setLoadState((state) => (state === "loading" ? "failed" : state));
        }, PDF_LOAD_TIMEOUT_MS);
    }, []);

    const onDocumentLoadSuccess = useCallback(({ numPages: total }: { numPages: number }) => {
        clearTimeout(loadDeadlineRef.current);
        setNumberPages(total);
        setLoadState("loaded");
    }, []);

    const onDocumentLoadError = useCallback(() => {
        clearTimeout(loadDeadlineRef.current);
        setLoadState("failed");
    }, []);

    // A new file starts loading again.
    useEffect(() => {
        setLoadState("loading");
        armLoadDeadline();

        return () => clearTimeout(loadDeadlineRef.current);
    }, [armLoadDeadline, data, url]);

    useEffect(() => {
        if (!containerRef.current) {
            return undefined;
        }

        const observer = new ResizeObserver((entries) => {
            for (const entry of entries) {
                setContainerWidth(entry.contentRect.width);
            }
        });

        observer.observe(containerRef.current);

        return () => observer.disconnect();
    }, []);

    const goToPrevPage = useCallback(() => setPageNumber((p) => Math.max(1, p - 1)), []);
    const goToNextPage = useCallback(() => setPageNumber((p) => Math.min(numberPages, p + 1)), [numberPages]);
    const zoomIn = useCallback(() => setScale((s) => Math.min(3, s + 0.25)), []);
    const zoomOut = useCallback(() => setScale((s) => Math.max(0.5, s - 0.25)), []);

    // Calculate page width: fit to container at scale 1
    const pageWidth = containerWidth ? (containerWidth - 32) * scale : undefined;

    const loadingPreview = (
        <div className="flex items-center justify-center py-12" role="status">
            <MagnifyingGlassPlusIcon aria-hidden="true" className="text-muted-foreground size-6 animate-pulse motion-reduce:animate-none" />
            <span className="sr-only">{t`Loading preview…`}</span>
        </div>
    );
    const documentOrLoading = pdfOptions ? (
        <Document
            file={file}
            loading={loadingPreview}
            onLoadError={onDocumentLoadError}
            onLoadProgress={armLoadDeadline}
            onLoadSuccess={onDocumentLoadSuccess}
            options={pdfOptions}
            // react-pdf 11 suspends by default; keep the inline `loading` UI instead.
            suspense={false}
        >
            <Page pageNumber={pageNumber} renderAnnotationLayer renderTextLayer width={pageWidth} />
        </Document>
    ) : (
        loadingPreview
    );

    return (
        <div className={cn("my-2 w-full max-w-2xl overflow-hidden rounded-lg border", fill && "flex flex-col", className)}>
            {/* Toolbar */}
            <div className="bg-muted/50 flex items-center justify-between border-b px-3 py-1.5">
                <div className="flex items-center gap-1">
                    <button
                        aria-label={t`Previous page`}
                        className="hover:bg-accent rounded p-1 disabled:opacity-40"
                        disabled={pageNumber <= 1}
                        onClick={goToPrevPage}
                        type="button"
                    >
                        <CaretLeftIcon aria-hidden="true" className="size-4" />
                    </button>
                    <span aria-live="polite" className="text-xs tabular-nums" role="status">
                        {pageNumber}
                        {" / "}
                        {numberPages || "–"}
                    </span>
                    <button
                        aria-label={t`Next page`}
                        className="hover:bg-accent rounded p-1 disabled:opacity-40"
                        disabled={pageNumber >= numberPages}
                        onClick={goToNextPage}
                        type="button"
                    >
                        <CaretRightIcon aria-hidden="true" className="size-4" />
                    </button>
                </div>

                <div className="flex items-center gap-1">
                    <button
                        aria-label={t`Zoom out`}
                        className="hover:bg-accent rounded p-1 disabled:opacity-40"
                        disabled={scale <= 0.5}
                        onClick={zoomOut}
                        type="button"
                    >
                        <MinusIcon aria-hidden="true" className="size-4" />
                    </button>
                    <span className="text-xs tabular-nums">{Math.round(scale * 100)}%</span>
                    <button
                        aria-label={t`Zoom in`}
                        className="hover:bg-accent rounded p-1 disabled:opacity-40"
                        disabled={scale >= 3}
                        onClick={zoomIn}
                        type="button"
                    >
                        <PlusIcon aria-hidden="true" className="size-4" />
                    </button>
                </div>

                {(filename || saveTarget !== undefined) && (
                    <div className="flex min-w-0 items-center gap-2">
                        {filename && <span className="text-muted-foreground max-w-[120px] truncate text-xs">{filename}</span>}
                        {saveTarget !== undefined && (
                            <a
                                aria-label={filename ? t`Download ${filename}` : t`Download`}
                                className="hover:bg-accent inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded p-1"
                                download={filename ?? "document.pdf"}
                                href={saveTarget}
                                // A middle click, a context menu or a focus uses the link's href without a click: it is read again first.
                                onAuxClick={refreshSaveHref}
                                onClick={(event) => {
                                    // Only a plain click saves: a modified one or another button opens the link in a tab, and must not clear
                                    // the alert of a save that failed.
                                    const saves = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
                                    const attempt = saves ? ++latestAttempt.current : latestAttempt.current;

                                    if (saves) {
                                        setSaveFailed(false);
                                    }

                                    // A data URL is already in the link: the browser saves it natively, since a fetch of it is blocked by the page's policy.
                                    const target = saveTargetNow();

                                    if (target !== undefined && DATA_URL.test(target)) {
                                        return;
                                    }

                                    saveOnClick(target, filename, "document.pdf", {
                                        // The alert says the save did not happen: the browser's error tab for the expired link is not opened as well.
                                        fallback: false,
                                        headersDeadlineMs: PDF_LOAD_TIMEOUT_MS,
                                        onFailure: () => {
                                            if (attempt === latestAttempt.current) {
                                                setSaveFailed(true);
                                            }
                                        },
                                    })(event);
                                }}
                                onContextMenu={refreshSaveHref}
                                onFocus={refreshSaveHref}
                                onKeyDown={refreshSaveHref}
                                onPointerDown={refreshSaveHref}
                                rel="noopener noreferrer"
                                target="_blank"
                            >
                                <DownloadSimpleIcon aria-hidden="true" className="size-4" />
                            </a>
                        )}
                    </div>
                )}
            </div>
            {saveFailed && (
                <p className="text-destructive px-1 text-xs" role="alert">
                    {t`The PDF could not be downloaded.`}
                </p>
            )}

            {/* PDF Content */}
            <div
                className={cn("overflow-auto bg-gray-100 p-4 dark:bg-gray-900", fill && "min-h-0 flex-1")}
                ref={containerRef}
                style={fill ? undefined : { maxHeight: "600px" }}
            >
                {loadState === "failed" || refused ? (
                    <p className="text-muted-foreground py-12 text-center text-sm" role="status">
                        {t`This preview could not be loaded.`}
                    </p>
                ) : (
                    documentOrLoading
                )}
            </div>
        </div>
    );
});

PdfViewer.displayName = "PdfViewer";

export default PdfViewer;
