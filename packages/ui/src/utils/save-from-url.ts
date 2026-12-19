import type { MouseEvent } from "react";

/**
 * Saving a file a link points at, under its own name.
 *
 * A browser ignores `<a download>` on a cross-origin link, and the app's files are served from the backend's origin
 * (signed storage URLs). So a plain download link saves a file under a random name, and an image, PDF or text file
 * opens in a tab instead of saving. These helpers fetch the file into a blob first, which is same-origin, so the name
 * holds. When the fetch fails (no CORS for this origin, a network error, no answer within `HEADERS_DEADLINE_MS`), the
 * URL is opened in a new tab and the browser decides between showing and saving it, as the plain link did.
 *
 * Any origin is fetched, since the signed storage URLs are cross-origin by design: the fetch reaches only the URL the
 * link itself opens, without cookies (another origin) or a referrer.
 */

/** A name that already ends in an extension. */
const HAS_EXTENSION = /\.[a-z0-9]{1,16}$/iu;

/** The extension a saved file gets from its type when its name has none. */
const EXTENSION_BY_TYPE: Record<string, string> = {
    "application/json": "json",
    "application/pdf": "pdf",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
    "application/zip": "zip",
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/webm": "webm",
    "image/avif": "avif",
    "image/gif": "gif",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/svg+xml": "svg",
    "image/webp": "webp",
    "text/csv": "csv",
    "text/markdown": "md",
    "text/plain": "txt",
    "video/mp4": "mp4",
    "video/ogg": "ogv",
    "video/quicktime": "mov",
    "video/webm": "webm",
};

/**
 * The name to save a file under: `filename` when it is given, else `fallback`, with the extension its type maps to when
 * the name has none. Pure; pinned by `save-from-url.test.ts`.
 */
export const saveName = (filename: string | undefined, type: string | undefined, fallback = "download"): string => {
    const name = filename?.trim() || fallback;

    if (HAS_EXTENSION.test(name)) {
        return name;
    }

    // Own keys only: a type such as "constructor" must not find an inherited property of the lookup object.
    const key = type?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const extension = key !== "" && Object.hasOwn(EXTENSION_BY_TYPE, key) ? EXTENSION_BY_TYPE[key] : undefined;

    return extension ? `${name}.${extension}` : name;
};

const clickAnchor = (href: string, filename: string, newTab: boolean): void => {
    const anchor = document.createElement("a");

    anchor.href = href;
    anchor.download = filename;
    anchor.rel = "noopener noreferrer";

    if (newTab) {
        anchor.target = "_blank";
    }

    // `appendChild`, not `append`: with the Workers types in scope, `append` resolves to an overload that rejects an element.
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
};

/** The schemes a file is fetched from. Anything else (`javascript:`, `file:`, …) is neither fetched nor opened. */
const FETCHABLE_PROTOCOLS = new Set(["blob:", "data:", "http:", "https:"]);

const isFetchable = (url: string): boolean => {
    try {
        return FETCHABLE_PROTOCOLS.has(new URL(url, document.baseURI).protocol);
    } catch {
        return false;
    }
};

/** A `data:` URL and its media type, read as the browser does (a leading space or `DATA:` is still one). */
const DATA_URL_TYPE = /^\s*data:([^;,]*)/iu;

/** The schemes an image download link may point at besides a `data:` raster image. */
const LINKABLE_PROTOCOLS = new Set(["blob:", "http:", "https:"]);

/** A `data:` URL of a raster image: no SVG, which can carry script when opened on its own. */
const DATA_RASTER_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp)[;,]/iu;

/**
 * `url` when a link may point at it as an image download (http(s), `blob:`, or a `data:` raster image), else
 * `undefined`. A link's own navigation (a click with a modifier, "open in new tab") skips `saveOnClick`, so a link to
 * a value a message could carry (`javascript:`, an HTML or SVG `data:` URL) must not be rendered at all.
 */
export const safeImageDownloadUrl = (url: string): string | undefined => {
    const trimmed = url.trim();
    let protocol: string;

    // The scheme as the browser reads it: `DATA:` or a leading space is still `data:` to a link.
    try {
        protocol = new URL(trimmed, document.baseURI).protocol;
    } catch {
        return undefined;
    }

    if (protocol === "data:") {
        return DATA_RASTER_IMAGE.test(trimmed) ? trimmed : undefined;
    }

    return LINKABLE_PROTOCOLS.has(protocol) ? trimmed : undefined;
};

/**
 * How long the response headers may take. The fallback opens a tab, which a browser allows only while the click's user
 * activation lasts (about a second in Safari, five in Chrome and Firefox), so a fetch that has not answered by then
 * gives way to it. The body is not under this deadline: saving a blob needs no activation.
 */
export const HEADERS_DEADLINE_MS = 1000;

/**
 * How long a body may go without delivering bytes before the save is aborted. The timer restarts only on a chunk that
 * carries bytes, so a slow but steady download is never cut off; an empty chunk does not postpone the deadline.
 */
export const STALL_MS = 30_000;

/** Whether a chunk's bytes sit in a plain ArrayBuffer, which a Blob accepts; a shared buffer is not. The tag is read so the check holds across realms. */
const ownsPlainBuffer = (chunk: Uint8Array): chunk is Uint8Array<ArrayBuffer> => Object.prototype.toString.call(chunk.buffer) === "[object ArrayBuffer]";

/** URLs being saved right now: a second click on one does not start a second transfer. */
/** One save of a URL: its failure callbacks, its new-tab choice, and the time its header deadline falls at (`null` waits). */
interface InFlightSave {
    deadlineAt: number | null;
    failures: (() => void)[];
    fallback: boolean;
    /** Re-arms the header timer while the fetch awaits headers, after a joiner moves the deadline later. */
    rearm?: () => void;
}

const savesInFlight = new Map<string, InFlightSave>();

/** How `saveFromUrl` waits for the file. */
export interface SaveOptions {
    /**
     * Whether a failed save opens the URL in a new tab. `false` leaves the failure to `onFailure`: a caller that tells the user
     * the save did not happen does not want the browser's error page as well. Default `true`.
     */
    fallback?: boolean;

    /**
     * How long the response headers may take before the save gives way to the new tab; `null` waits for them. Default
     * {@link HEADERS_DEADLINE_MS}, for a save started by the click itself. A caller that awaits something first (the
     * vault asks for the link) has spent the click's activation already, so it waits instead.
     */
    headersDeadlineMs?: number | null;

    /**
     * Called when the fetch or the body read fails or stalls (see {@link STALL_MS}). The URL then opens in a new tab,
     * unless the callback synchronously starts a replacement save for the same URL. A returned promise is not awaited,
     * and a rejection from it is discarded. A caller can tell the user the in-page save did not happen.
     */
    onFailure?: () => void;
}

/** Where the media type of a `Content-Type` value ends: its parameters (`;`) or a second, combined type (`,`). */
const MEDIA_TYPE_END = /[,;]/u;

/**
 * Reads the body chunk by chunk and aborts `controller` when no chunk arrives within {@link STALL_MS}; aborting
 * releases the connection and rejects the read.
 */
const readBody = async (response: Response, controller: AbortController): Promise<Blob> => {
    if (!response.body) {
        return await response.blob();
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    // Aborting the fetch errors its body stream, which rejects the pending `read()`. Re-armed only by a chunk that carries
    // bytes: an empty chunk does not postpone the deadline.
    const arm = (): ReturnType<typeof setTimeout> => setTimeout(() => controller.abort(), STALL_MS);
    let stall = arm();

    try {
        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            // A chunk must own a plain buffer, the only kind a Blob accepts: anything else is refused, not cast.
            if (!ownsPlainBuffer(value)) {
                throw new TypeError("The response body is not a plain byte buffer");
            }

            if (value.byteLength > 0) {
                chunks.push(value);
                clearTimeout(stall);
                stall = arm();
            }
        }
    } catch (error) {
        reader.cancel().catch(() => undefined);

        throw error;
    } finally {
        clearTimeout(stall);
    }

    // Only the media type: a combined value such as "text/plain, image/png" would map to no extension.
    const type = response.headers.get("content-type")?.split(MEDIA_TYPE_END, 1)[0]?.trim().toLowerCase() ?? "";

    return new Blob(chunks, { type });
};

const fetchBlob = async (url: string, save: InFlightSave): Promise<Blob | undefined> => {
    const controller = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;

    // The header timer runs to the save's deadline, which a joining caller may move later while the headers are still awaited.
    const arm = (): void => {
        clearTimeout(deadline);
        deadline = save.deadlineAt === null ? undefined : setTimeout(() => controller.abort(), Math.max(0, save.deadlineAt - Date.now()));
    };

    arm();
    save.rearm = arm;

    try {
        const response = await fetch(url, { referrerPolicy: "no-referrer", signal: controller.signal });

        clearTimeout(deadline);
        save.rearm = undefined;

        if (!response.ok) {
            await response.body?.cancel();

            return undefined;
        }

        return await readBody(response, controller);
    } catch {
        return undefined;
    } finally {
        clearTimeout(deadline);
    }
};

/**
 * Saves the file at `url` as `filename` (see the module comment for why it is fetched first). A URL of another scheme
 * than http(s), blob or data is left alone, and so is a second save of a URL still being fetched.
 */
export const saveFromUrl = async (url: string, filename?: string, fallbackName?: string, options: SaveOptions = {}): Promise<void> => {
    if (!isFetchable(url)) {
        return;
    }

    // A `data:` URL holds the file already, and the page's `connect-src` does not allow fetching one: the link saves it as it is.
    const dataType = DATA_URL_TYPE.exec(url)?.[1];

    if (dataType !== undefined) {
        clickAnchor(url, saveName(filename, dataType, fallbackName), false);

        return;
    }

    // A second save of a URL still being fetched joins the first: its failure callback and its new-tab choice are kept for that
    // one save, so neither caller is dropped silently.
    const headersDeadlineMs = options.headersDeadlineMs === undefined ? HEADERS_DEADLINE_MS : options.headersDeadlineMs;
    const headersDeadlineAt = headersDeadlineMs === null ? null : Date.now() + headersDeadlineMs;
    const joined = savesInFlight.get(url);

    if (joined) {
        if (options.onFailure) {
            joined.failures.push(options.onFailure);
        }

        // A caller that wants a new tab on failure needs it while the click's activation holds, so the shared wait is brought to its
        // own. Only a caller that wants no tab may lengthen the shared wait, and only while no caller wants one.
        if (options.fallback !== false) {
            if (headersDeadlineAt !== null && (joined.deadlineAt === null || headersDeadlineAt < joined.deadlineAt)) {
                joined.deadlineAt = headersDeadlineAt;
                joined.rearm?.();
            }
        } else if (!joined.fallback && joined.deadlineAt !== null && (headersDeadlineAt === null || headersDeadlineAt > joined.deadlineAt)) {
            joined.deadlineAt = headersDeadlineAt;
            joined.rearm?.();
        }

        joined.fallback ||= options.fallback !== false;

        return;
    }

    const entry: InFlightSave = {
        deadlineAt: headersDeadlineAt,
        failures: options.onFailure ? [options.onFailure] : [],
        fallback: options.fallback !== false,
    };

    savesInFlight.set(url, entry);

    // Released exactly once: a retry started from `onFailure` registers the same URL again, and the `finally` below must
    // not drop that entry.
    let released = false;
    const release = (): void => {
        if (released) {
            return;
        }

        released = true;
        savesInFlight.delete(url);
    };

    try {
        const blob = await fetchBlob(url, entry);

        if (!blob) {
            // Released first, so a callback that retries this URL starts a new save instead of being ignored.
            release();

            // Every caller that joined this save hears of the failure. A throwing callback must not cost the others theirs, and a
            // thenable (from any realm) that rejects is handled here, so the rejection cannot reach the app's global error handler.
            for (const failure of entry.failures) {
                try {
                    Promise.resolve(failure()).catch(() => undefined);
                } catch {
                    // Reporting is best-effort; the new tab below is the recovery for the others.
                }
            }

            // A retry started by a callback is registered again: it takes over, and a second download from the new tab would
            // save the file twice. A caller that does not want a new tab (`fallback: false`) gets none.
            if (savesInFlight.has(url) || !entry.fallback) {
                return;
            }

            clickAnchor(url, saveName(filename, undefined, fallbackName), true);

            return;
        }

        const blobUrl = URL.createObjectURL(blob);

        clickAnchor(blobUrl, saveName(filename, blob.type, fallbackName), false);
        // Revoked on the next task: the click has already handed the blob to the download.
        setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
    } finally {
        release();
    }
};

/**
 * An `onClick` for a download link (`<a download href>`): a plain click saves the file under `filename` through
 * {@link saveFromUrl}; a click with a modifier or another button (open in a new tab or window) keeps the link's own
 * behaviour, and so does a link with no URL.
 */
export const saveOnClick =
    (url: string | undefined, filename?: string, fallbackName?: string, options?: SaveOptions) =>
    (event: MouseEvent<HTMLAnchorElement>): void => {
        if (!url || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
            return;
        }

        event.preventDefault();
        // It does not reject: a failed fetch falls back to opening the URL.
        saveFromUrl(url, filename, fallbackName, options).catch(() => undefined);
    };
