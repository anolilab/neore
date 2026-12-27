import { useLingui } from "@lingui/react/macro";
import { formatFileSize } from "@neore/ui/components/file-renderers/file-type-utilities";
import cn from "@neore/ui/utils/cn";
import { XIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ErrorBoundary } from "@/components/error-boundary";
import type { LineSelection } from "@/features/canvas/editors/selection-lines";
import type { HostPreviewFile } from "@/features/chat/core/stores/chat-ui-store";
import { useCanvasState } from "@/features/chat/core/stores/chat-ui-store";

import { incompleteLineOf } from "./file-quote";
import FileQuoteBar from "./file-quote-bar";
import FileSaveButton from "./file-save-button";
import { attempt, useFilesClient } from "./files-client";
import { useFilesEpoch } from "./files-epoch";
import type { FilesBlock, FileView } from "./files-model";
import { baseName, languageOf } from "./files-model";
import { FileRefusedCard, FilesBlockedCard, FilesCard } from "./files-notice";
import { useFilesTurnEnd } from "./use-files-turn-end";

const CanvasCodemirrorEditor = lazy(() => import("@/features/canvas/editors/canvas-codemirror-editor"));
const PdfViewer = lazy(() => import("@neore/ui/components/file-renderers/pdf-viewer"));

// 32px, and 44px on a touch screen, as the PDF panel's own controls.
const ICON_BUTTON = "hover:bg-accent inline-flex items-center justify-center rounded p-2 pointer-coarse:size-11";

/** `readAt` is when this version was read: the line numbers of a quote belong to it, and the quote says when it was viewed. */
type Shown = { block: FilesBlock; status: "blocked" } | { status: "loading" } | { readAt: number; status: "ready"; view: FileView };

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, index) => byte === b[index]);

/** Whether a second read shows what the first did: the same words, the same bytes. */
const sameView = (a: FileView, b: FileView): boolean => {
    if (a.kind !== b.kind || a.size !== b.size) {
        return false;
    }

    if (a.kind === "text" && b.kind === "text") {
        return a.text === b.text && a.truncated === b.truncated;
    }

    if ((a.kind === "image" && b.kind === "image") || (a.kind === "pdf" && b.kind === "pdf")) {
        return sameBytes(a.bytes, b.bytes);
    }

    return a.kind !== "refused" || (b.kind === "refused" && a.reason === b.reason);
};

/**
 * An image from the bytes the computer sent, as a `blob:` address that exists only while it is on screen: revoked when the image
 * changes, the file closes or the panel goes. The type comes from the computer's own typing of the bytes (`files-model.ts#IMAGE_MIMES`).
 */
const ImageView: FC<{ alt: string; bytes: Uint8Array; mime: string }> = ({ alt, bytes, mime }) => {
    const [address, setAddress] = useState<string | undefined>(undefined);

    useEffect(() => {
        const created = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));

        setAddress(created);

        return () => {
            URL.revokeObjectURL(created);
        };
    }, [bytes, mime]);

    return (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-2">
            {address !== undefined && <img alt={alt} className="max-h-full max-w-full object-contain" src={address} />}
        </div>
    );
};

const Loading: FC = () => {
    const { t } = useLingui();

    return <span className="text-muted-foreground p-3 text-sm" role="status">{t`Loading preview…`}</span>;
};

/** The text of a file, with the bar that quotes the lines selected in it into the message to the agent. */
const TextView: FC<{ lines: HostPreviewFile["lines"]; name: string; readAt: number; rel: string; threadId: string; view: FileView & { kind: "text" } }> = ({
    lines,
    name,
    readAt,
    rel,
    threadId,
    view,
}) => {
    const { t } = useLingui();
    const [selection, setSelection] = useState<LineSelection | null>(null);
    const incompleteLine = useMemo(() => incompleteLineOf(view.text, view.truncated), [view.text, view.truncated]);

    return (
        <>
            {view.truncated && (
                <p className="text-muted-foreground border-b px-3 py-1.5 text-xs">{t`Showing the first part of this file. The whole file is ${formatFileSize(view.size)}.`}</p>
            )}
            <div className="min-h-0 flex-1 overflow-hidden">
                <Suspense fallback={<Loading />}>
                    <CanvasCodemirrorEditor
                        content={view.text}
                        label={t`Contents of ${name}`}
                        language={languageOf(name)}
                        onSelectionLines={setSelection}
                        readOnly
                        showLines={lines}
                    />
                </Suspense>
            </div>
            {selection !== null && <FileQuoteBar incompleteLine={incompleteLine} path={rel} readAt={readAt} selection={selection} threadId={threadId} />}
        </>
    );
};

const FileBody: FC<{ lines: HostPreviewFile["lines"]; name: string; readAt: number; rel: string; threadId: string; view: FileView }> = ({
    lines,
    name,
    readAt,
    rel,
    threadId,
    view,
}) => {
    const { t } = useLingui();

    switch (view.kind) {
        case "binary": {
            return (
                <FilesCard
                    className="m-3"
                    detail={t`It is ${formatFileSize(view.size)} and is not text, an image or a PDF, so the files view cannot show it.`}
                    title={t`This file cannot be shown`}
                />
            );
        }
        case "image": {
            return <ImageView alt={name} bytes={view.bytes} mime={view.mime} />;
        }
        case "pdf": {
            return (
                <Suspense fallback={<Loading />}>
                    <PdfViewer className="my-0 min-h-0 max-w-none flex-1 rounded-none border-0" data={view.bytes} filename={name} fill hideSave />
                </Suspense>
            );
        }
        case "refused": {
            return <FileRefusedCard className="m-3" reason={view.reason} size={view.size} />;
        }
        // The last kind: text.
        default: {
            return <TextView lines={lines} name={name} readAt={readAt} rel={rel} threadId={threadId} view={view} />;
        }
    }
};

/** One file, read when it opens and again when the folder may have changed: a different copy is offered, never swapped in under the reader. */
const HostFileBody: FC<{ file: HostPreviewFile; onView: (view: FileView) => void }> = ({ file, onView }) => {
    const { t } = useLingui();
    const client = useFilesClient(file.threadId);
    const epoch = useFilesEpoch(file.threadId);
    const [shown, setShown] = useState<Shown>({ status: "loading" });
    const [fresher, setFresher] = useState<{ readAt: number; view: FileView } | undefined>(undefined);
    const shownReference = useRef(shown);
    const epochAtOpen = useRef(epoch);
    const name = baseName(file.rel);

    useEffect(() => {
        shownReference.current = shown;

        if (shown.status === "ready") {
            onView(shown.view);
        }
    }, [onView, shown]);

    useEffect(() => {
        let cancelled = false;

        const run = async () => {
            const result = await attempt(async () => await client.read(file.rel));

            if (!cancelled) {
                setShown(result.block === undefined ? { readAt: Date.now(), status: "ready", view: result.value } : { block: result.block, status: "blocked" });
            }
        };

        void run();

        return () => {
            cancelled = true;
        };
    }, [client, file.rel]);

    useEffect(() => {
        if (epoch === epochAtOpen.current) {
            return undefined;
        }

        let cancelled = false;

        const run = async () => {
            const result = await attempt(async () => await client.read(file.rel));
            const { current } = shownReference;

            if (cancelled || result.block !== undefined) {
                return;
            }

            // What the reader sees is kept; only a read that differs from it is offered. A read that failed changes nothing.
            if (current.status === "blocked") {
                setShown({ readAt: Date.now(), status: "ready", view: result.value });
            } else if (current.status === "ready") {
                setFresher(sameView(current.view, result.value) ? undefined : { readAt: Date.now(), view: result.value });
            }
        };

        void run();

        return () => {
            cancelled = true;
        };
    }, [client, epoch, file.rel]);

    return (
        <>
            {fresher !== undefined && (
                <div className="bg-accent flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs">
                    <span>{t`This file changed since you opened it.`}</span>
                    <button
                        className="text-primary-text underline underline-offset-4"
                        onClick={() => {
                            setShown({ readAt: fresher.readAt, status: "ready", view: fresher.view });
                            setFresher(undefined);
                        }}
                        type="button"
                    >
                        {t`Show the new version`}
                    </button>
                </div>
            )}
            <div className="flex min-h-0 flex-1 flex-col">
                {shown.status === "loading" && <Loading />}
                {shown.status === "blocked" && <FilesBlockedCard block={shown.block} className="m-3" />}
                {shown.status === "ready" && (
                    <FileBody lines={file.lines} name={name} readAt={shown.readAt} rel={file.rel} threadId={file.threadId} view={shown.view} />
                )}
            </div>
        </>
    );
};

/**
 * A file of a coding thread's folder in the side panel, read-only. The bytes live in this panel's state and nowhere else: not a store, a
 * query, a URL, storage or analytics; closing the panel drops them and revokes the image's address. A copy the person saves is read
 * for that one download (`file-save-button.tsx`).
 */
const HostFilePanel: FC<{ className?: string; file: HostPreviewFile }> = ({ className, file }) => {
    const { t } = useLingui();
    const { closeCanvas } = useCanvasState();

    // The file whose view was refused for good. One that is only too large to show may still be small enough to save.
    const [refusedRel, setRefusedRel] = useState<string>();
    const { rel } = file;
    const onView = useCallback((view: FileView) => setRefusedRel(view.kind === "refused" && view.reason !== "too_large" ? rel : undefined), [rel]);

    useFilesTurnEnd(file.threadId);

    const headingReference = useRef<HTMLHeadingElement>(null);
    const rootReference = useRef<HTMLDivElement>(null);
    const openerReference = useRef<HTMLElement | undefined>(undefined);

    // Each opened file moves focus here, so a keyboard user is not left behind in the tab.
    useEffect(() => {
        openerReference.current = file.opener;
        headingReference.current?.focus();
    }, [file.opener, file.rel]);

    // Closed with focus inside: it goes back to the row that opened the file, if that row is still on screen.
    useEffect(() => {
        const root = rootReference.current;

        return () => {
            const opener = openerReference.current;
            const active = document.activeElement;
            const focusLost = !active || active === document.body || !active.isConnected || root?.contains(active) === true;

            if (focusLost && opener?.isConnected === true) {
                opener.focus();
            }
        };
    }, []);

    return (
        <div className={cn("ph-no-capture flex h-full min-h-0 flex-col", className)} ref={rootReference}>
            <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
                <div className="min-w-0">
                    <h2 className="truncate text-sm font-medium" ref={headingReference} tabIndex={-1}>
                        {baseName(file.rel)}
                    </h2>
                    <p className="text-muted-foreground truncate text-xs" title={file.rel}>
                        {file.rel}
                    </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                    {refusedRel !== file.rel && <FileSaveButton className={ICON_BUTTON} key={file.rel} rel={file.rel} threadId={file.threadId} />}
                    <button aria-label={t`Close`} className={ICON_BUTTON} onClick={closeCanvas} type="button">
                        <XIcon aria-hidden="true" className="size-4" />
                    </button>
                </div>
            </div>
            <ErrorBoundary
                fallback={() => (
                    <p className="text-muted-foreground p-3 text-sm" role="alert">
                        {t`This preview could not be loaded.`}
                    </p>
                )}
                key={file.rel}
                showToast={false}
            >
                <HostFileBody file={file} onView={onView} />
            </ErrorBoundary>
        </div>
    );
};

export default HostFilePanel;
