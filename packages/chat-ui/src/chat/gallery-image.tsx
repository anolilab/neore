import { useLingui } from "@lingui/react/macro";
import { safeImageDownloadUrl, saveOnClick } from "@neore/ui/utils/save-from-url";
import { Download } from "lucide-react";
import type { FC } from "react";

import cn from "../utils/cn";
import { useFileAction } from "./file-action-context";
import { useImageOpener } from "./image-open-context";

/**
 * A tool's image: a button that opens the gallery at it when the app provides one, else a plain image. The button's
 * name says what a click does; the picture inside is then decorative. A save link sits beside it (not inside the
 * button) when `fallbackName` is given, for a source that is safe to link to (`safeImageDownloadUrl`); the same source the picture renders from.
 */
export const GalleryImage: FC<{
    alt: string;
    buttonClassName?: string;
    className?: string;
    /** The name the image is saved under when it has none of its own (a tool image has not); no save link when omitted. */
    fallbackName?: string;
    imageKey: string;
    src: string;
}> = ({ alt, buttonClassName, className, fallbackName, imageKey, src }) => {
    const { t } = useLingui();
    const open = useImageOpener();
    const renderFileAction = useFileAction();
    const downloadUrl = fallbackName ? safeImageDownloadUrl(src) : undefined;
    const picture = open ? (
        <button
            aria-label={t`Open ${alt} in the image gallery`}
            className={cn("focus-visible:ring-ring cursor-zoom-in rounded focus-visible:ring-2 focus-visible:outline-none", buttonClassName)}
            onClick={(event) => open(imageKey, event.currentTarget)}
            type="button"
        >
            <img alt="" className={className} src={src} />
        </button>
    ) : (
        <img alt={alt} className={className} src={src} />
    );

    if (downloadUrl === undefined) {
        return picture;
    }

    return (
        <div className="group/gallery-image relative max-w-full">
            {picture}
            {/* Top left, as on a reply's own image. Always shown where nothing can hover. */}
            <a
                aria-label={t`Download image`}
                className="bg-background/80 hover:bg-background absolute top-2 left-2 inline-flex size-8 items-center justify-center rounded-md border opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-focus-within/gallery-image:opacity-100 group-hover/gallery-image:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                download={fallbackName}
                href={downloadUrl}
                onClick={saveOnClick(downloadUrl, undefined, fallbackName)}
                rel="noopener noreferrer"
                target="_blank"
                title={t`Download image`}
            >
                <Download aria-hidden="true" className="size-4" />
            </a>
            {renderFileAction?.({
                className:
                    "bg-background/80 hover:bg-background absolute top-2 left-12 border opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-focus-within/gallery-image:opacity-100 group-hover/gallery-image:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
                filename: fallbackName,
                url: src,
            })}
        </div>
    );
};
