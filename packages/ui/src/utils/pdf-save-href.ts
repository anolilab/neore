import { safeImageDownloadUrl } from "./save-from-url";

/** A `data:` URL of a PDF is a valid save target; any other `data:` type (HTML, SVG) would save as an attacker-chosen file. */
const PDF_DATA_URL = /^data:application\/pdf[;,]/iu;
const DATA_URL = /^data:/iu;

/**
 * The `href` of a PDF's save link: a PDF data URL, or an http(s) or `blob:` URL. Any other `data:` URL is refused, even a
 * raster image, since a download would save its bytes under the PDF's name. `undefined` means no link.
 */
export const pdfSaveHref = (url: string): string | undefined => {
    const trimmed = url.trim();

    if (PDF_DATA_URL.test(trimmed)) {
        return trimmed;
    }

    return DATA_URL.test(trimmed) ? undefined : safeImageDownloadUrl(trimmed);
};
