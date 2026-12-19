import { useLingui } from "@lingui/react/macro";
import { safeImageDownloadUrl, saveOnClick } from "@neore/ui/utils/save-from-url";
import { Download } from "lucide-react";
import type { FC } from "react";

import cn from "../utils/cn";
import { useImageOpener } from "./image-open-context";

/** Where the save control sits. Top left, as on a reply's own image; always shown where nothing can hover. */
const SAVE_LINK_CLASS =
    "bg-background/80 hover:bg-background absolute top-2 left-2 inline-flex size-8 items-center justify-center rounded-md border opacity-0 shadow-sm backdrop-blur-sm transition-opacity group-focus-within/gallery-image:opacity-100 group-hover/gallery-image:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100";

/**
 * A tool's image: a button that opens the gallery at it when the app provides one, else a plain image. The button's
 * name says what a click does; the picture inside is then decorative. A save link sits beside it (not inside the
 * button) when `saveName` is given, for a source that is safe to link to (`safeImageDownloadUrl`); the same source the picture renders from.
 */
export const GalleryImage: FC<{
    alt: string;
    buttonClassName?: string;
    className?: string;
    imageKey: string;
    /** The name the image is saved under when it has none of its own (a tool image has not); no save link when omitted. */
    saveName?: string;
    src: string;
}> = ({ alt, buttonClassName, className, imageKey, saveName, src }) => {
    const { t } = useLingui();
    const open = useImageOpener();
    const downloadUrl = saveName ? safeImageDownloadUrl(src) : undefined;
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

    if (!saveName || downloadUrl === undefined) {
        return picture;
    }

    return (
        <div className="group/gallery-image relative max-w-full">
            {picture}
            <a
                aria-label={t`Download image`}
                className={SAVE_LINK_CLASS}
                download={saveName}
                href={downloadUrl}
                onClick={saveOnClick(downloadUrl, undefined, saveName)}
                rel="noopener noreferrer"
                target="_blank"
                title={t`Download image`}
            >
                <Download aria-hidden="true" className="size-4" />
            </a>
        </div>
    );
};
