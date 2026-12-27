"use client";

import { useLingui } from "@lingui/react/macro";
import {
    DownloadSimpleIcon,
    FileArchiveIcon,
    FileAudioIcon,
    FileCodeIcon,
    FileIcon,
    FileImageIcon,
    FileTextIcon,
    FileVideoIcon,
    TableIcon,
} from "@phosphor-icons/react";
import cn from "@ui/utils/cn";
import { saveOnClick } from "@ui/utils/save-from-url";
import type { FC } from "react";
import { memo, useMemo } from "react";

import { formatFileSize } from "./file-type-utilities";

export interface GenericFileCardProps {
    className?: string;
    /** Replaces the type and size line, for a card that stands in for a preview that could not be shown. */
    description?: string;
    filename?: string;
    fileSize?: number;
    mediaType?: string;
    url?: string;
}

const ICON_MAP: Record<string, FC<{ className?: string }>> = {
    "application/gzip": FileArchiveIcon,
    "application/json": FileCodeIcon,
    "application/pdf": FileTextIcon,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": FileTextIcon,
    "application/xml": FileCodeIcon,
    "application/zip": FileArchiveIcon,
    "text/csv": TableIcon,
    "text/html": FileCodeIcon,
    "text/plain": FileTextIcon,
};

const getIconForFile = (mediaType?: string, filename?: string): FC<{ className?: string }> => {
    if (mediaType) {
        // Own keys only: a media type or an extension comes from the file, and `constructor` is no icon.
        const known = Object.hasOwn(ICON_MAP, mediaType) ? ICON_MAP[mediaType] : undefined;

        if (known) {
            return known;
        }

        if (mediaType.startsWith("image/")) {
            return FileImageIcon;
        }

        if (mediaType.startsWith("video/")) {
            return FileVideoIcon;
        }

        if (mediaType.startsWith("audio/")) {
            return FileAudioIcon;
        }

        if (mediaType.startsWith("text/")) {
            return FileTextIcon;
        }
    }

    const extension = filename?.split(".").pop()?.toLowerCase() ?? "";
    const extensionMap: Record<string, FC<{ className?: string }>> = {
        csv: TableIcon,
        doc: FileTextIcon,
        docx: FileTextIcon,
        gz: FileArchiveIcon,
        html: FileCodeIcon,
        js: FileCodeIcon,
        json: FileCodeIcon,
        md: FileTextIcon,
        mp3: FileAudioIcon,
        mp4: FileVideoIcon,
        pdf: FileTextIcon,
        py: FileCodeIcon,
        rar: FileArchiveIcon,
        ts: FileCodeIcon,
        tsx: FileCodeIcon,
        txt: FileTextIcon,
        wav: FileAudioIcon,
        webm: FileVideoIcon,
        xlsx: TableIcon,
        xml: FileCodeIcon,
        zip: FileArchiveIcon,
    };

    return (Object.hasOwn(extensionMap, extension) ? extensionMap[extension] : undefined) ?? FileIcon;
};

const GenericFileCard: FC<GenericFileCardProps> = memo(({ className, description, filename, fileSize, mediaType, url }) => {
    const { t } = useLingui();
    const Icon = useMemo(() => getIconForFile(mediaType, filename), [mediaType, filename]);
    const displayName = filename || t`Download file`;

    return (
        <a
            className={cn(
                "group my-2 flex w-full max-w-sm items-center gap-3 rounded-lg border p-3 transition-colors",
                "hover:bg-accent hover:border-accent-foreground/20",
                className,
            )}
            download={filename}
            href={url}
            onClick={saveOnClick(url, filename)}
            rel="noopener noreferrer"
            target="_blank"
        >
            <div className="bg-muted flex size-10 shrink-0 items-center justify-center rounded-md">
                <Icon aria-hidden="true" className="text-muted-foreground size-5" />
            </div>
            <div className="min-w-0 flex-1">
                {/* The name comes from the content, so the visible text is part of it; the hidden word says what the link does. */}
                <div className="truncate text-sm font-medium">
                    {filename && <span className="sr-only">{t`Download`} </span>}
                    {displayName}
                </div>
                <div className="text-muted-foreground text-xs">
                    {description ?? (
                        <>
                            {mediaType && <span>{mediaType}</span>}
                            {mediaType && fileSize != null && " · "}
                            {fileSize != null && <span>{formatFileSize(fileSize)}</span>}
                        </>
                    )}
                </div>
            </div>
            <DownloadSimpleIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
        </a>
    );
});

GenericFileCard.displayName = "GenericFileCard";

export default GenericFileCard;
