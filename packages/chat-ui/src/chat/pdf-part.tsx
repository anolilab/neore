import SaveFileButton from "@neore/ui/components/save-file-button";
import { isFetchableUrl, useFetchableOrigins } from "@neore/ui/hooks/use-fetchable-origins";
import { rememberPdfUrl, requestPdfPreview } from "@neore/ui/utils/pdf-preview-event";
import { pdfSaveHref } from "@neore/ui/utils/pdf-save-href";
import type { FC } from "react";
import { lazy, useEffect, useState } from "react";

const PdfThumbnail = lazy(() => import("@neore/ui/components/file-renderers/pdf-thumbnail"));
const PdfViewer = lazy(() => import("@neore/ui/components/file-renderers/pdf-viewer"));

interface PdfPartProps {
    filename?: string;
    url: string;
}

/**
 * A PDF attachment shows its first page. A click asks the app to open the file in its side panel; where no panel
 * listens (a shared view, say) the click shows the inline viewer instead. A save button sits beside the thumbnail for a
 * URL the viewer would offer to save (`pdfSaveHref`, on an origin the page may fetch), so the file saves without opening it.
 */
const PdfPart: FC<PdfPartProps> = ({ filename, url }) => {
    // The inline viewer belongs to the URL it was chosen for: a refreshed URL is a new attachment, and starts as a thumbnail.
    const [inlineUrl, setInlineUrl] = useState<string | undefined>(undefined);
    const inline = inlineUrl === url;
    const origins = useFetchableOrigins();
    const saveHref = pdfSaveHref(url);

    // A re-signed URL replaces an expiring one; a panel already showing this file takes its links from the newest.
    useEffect(() => {
        rememberPdfUrl(url);
    }, [url]);

    if (inline) {
        return <PdfViewer filename={filename} url={url} />;
    }

    const open = (opener: HTMLElement) => {
        if (!requestPdfPreview({ filename, opener, url })) {
            setInlineUrl(url);
        }
    };

    // A new URL is a new attachment: its thumbnail starts over rather than keeping a failure or page count.
    const thumbnail = <PdfThumbnail filename={filename} key={url} onOpen={open} url={url} />;

    if (saveHref === undefined || !isFetchableUrl(saveHref, origins)) {
        return thumbnail;
    }

    return (
        <div className="flex w-fit max-w-full items-start gap-1">
            {thumbnail}
            <SaveFileButton fallbackName="document.pdf" filename={filename} url={saveHref} />
        </div>
    );
};

export default PdfPart;
