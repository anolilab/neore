/**
 * "Copy file" on a chat file: the shell downloads it into its own folder and puts it on the clipboard AS A FILE, so it pastes
 * into a file manager or a mail program (`copy-file.test.ts`). The page names a URL and a file name, both untrusted: only the
 * site's and the backend's origins are fetched, without cookies and without following a redirect, and the name cannot leave
 * the folder. The clipboard holds a path, not bytes, so the newest copy stays on disk until the next one or the quit.
 */
import { rmSync } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { LOOPBACK_HOSTS } from "./site.js";

export type CopyFileResult = "copied" | "failed" | "superseded" | "too-large";

export const MAX_COPIED_FILE_BYTES = 100 * 1024 * 1024;
export const COPY_DEADLINE_MS = 60_000;

/** The format file managers descended from GNOME's read; the others take the URI list. */
export const GNOME_COPIED_FILES = 'electron application/osclipboard;format="x-special/gnome-copied-files"';

const COPY_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set<NodeJS.Platform>(["darwin", "linux", "win32"]);

export const supportsFileCopy = (platform: NodeJS.Platform): boolean => COPY_PLATFORMS.has(platform);

/** `raw` when it is a file of one of `origins`: https, or plain http on this machine (a dev backend). Never `blob:`, `data:` or `file:`. */
export const copyableFileUrl = (origins: ReadonlyArray<URL>, raw: unknown): URL | undefined => {
    const url = typeof raw === "string" ? URL.parse(raw) : null;

    // The second test refuses a URL that carries a login, which is not one the backend signs.
    if (url === null || !url.href.startsWith(`${url.origin}/`) || origins.every((origin) => url.origin !== origin.origin)) {
        return undefined;
    }

    return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) ? url : undefined;
};

// Separators and what Windows forbids, control characters, and the direction overrides that disguise an extension.
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Bidi_Control}<>:"/\\|?*]/gu;
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[\d¹²³]|lpt[\d¹²³]) *(?:\.|$)/iu;
const EXTENSION = /\.[a-z0-9]{1,16}$/iu;
const LEADING_DOTS_AND_SPACES = /^[\s.]+/u;
const DOT_OR_SPACE = /[\s.]/u;
/** Below the 255 that file systems allow, and counted in bytes because that is what ext4 counts. */
const MAX_NAME_BYTES = 200;

const EXTENSION_BY_TYPE: Record<string, string> = {
    "application/json": ".json",
    "application/pdf": ".pdf",
    "application/zip": ".zip",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
    "image/gif": ".gif",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "text/csv": ".csv",
    "text/markdown": ".md",
    "text/plain": ".txt",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
};

/** Windows drops a trailing dot or space, which would rename the file under us. Read from the end: a regex would backtrack. */
const trimEnd = (name: string): string => {
    let end = name.length;

    while (end > 0 && DOT_OR_SPACE.test(name.charAt(end - 1))) {
        end -= 1;
    }

    return name.slice(0, end);
};

/** A file name for this folder and every file system, from the page's `raw`; the response's type gives a missing extension. */
export const safeFileName = (raw: unknown, contentType: string | null): string => {
    const cleaned = trimEnd((typeof raw === "string" ? raw.slice(0, 1024) : "").replaceAll(UNSAFE_CHARACTERS, "_").replace(LEADING_DOTS_AND_SPACES, ""));
    const name = cleaned === "" ? "file" : cleaned;
    const own = EXTENSION.exec(name)?.[0];
    const type = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const extension = own ?? (Object.hasOwn(EXTENSION_BY_TYPE, type) ? EXTENSION_BY_TYPE[type] : "");
    const stem = own === undefined ? name : name.slice(0, -own.length);
    const characters = [...(DEVICE_NAME.test(name) ? `_${stem}` : stem)];

    while (Buffer.byteLength(characters.join("") + extension) > MAX_NAME_BYTES) {
        characters.pop();
    }

    return characters.join("") + extension;
};

/**
 * What `clipboard.write` takes to hold the file at `fileUrl`. Electron turns `text/uri-list` into the system's own "copied
 * files" format (a file URL on macOS, `CF_HDROP` on Windows, the URI list on Linux).
 */
export const clipboardFilePayload = (platform: NodeJS.Platform, fileUrl: string): Record<string, string> => {
    return { "text/uri-list": fileUrl, ...platform === "linux" && { [GNOME_COPIED_FILES]: `copy\n${fileUrl}` } };
};

export interface FileCopierDependencies {
    deadlineMs?: number;
    /** A folder of this app's own: it is emptied at start and at quit. */
    directory: string;
    fetch: (url: string, init: RequestInit) => Promise<Response>;
    log: (message: string) => void;
    /** Tells the system the file came from the network, as a browser's download does. */
    markDownloaded: (file: string) => Promise<void>;
    maxBytes?: number;
    /** The site's and the backend's. Read at each copy: a backend origin the shell refuses then fails the copy, not the start. */
    origins: () => ReadonlyArray<URL>;
    platform: NodeJS.Platform;
    writeClipboard: (payload: Record<string, string>) => Promise<void>;
}

/** The sender shape the main process checks; `senderFrame` is what `isTrustedUrl` reads. */
export interface CopyFileSender {
    senderFrame?: { url: string } | null;
}

const SUPERSEDED = "superseded";

/** `false` when the body is larger than `maxBytes`. The abort also ends a read that is waiting for bytes. */
const writeBody = async (body: ReadableStream<Uint8Array>, file: string, maxBytes: number, signal: AbortSignal): Promise<boolean> => {
    const reader = body.getReader();
    const cancel = async (): Promise<void> => {
        try {
            await reader.cancel();
        } catch {
            // The stream has already failed: there is nothing left to end.
        }
    };
    const onAbort = (): void => {
        cancel();
    };
    const handle = await open(file, "wx");

    signal.addEventListener("abort", onAbort, { once: true });

    try {
        let received = 0;

        for (;;) {
            signal.throwIfAborted();

            // eslint-disable-next-line no-await-in-loop -- chunks are read and written in order
            const { done, value } = await reader.read();

            // A cancelled read ends like a finished one.
            signal.throwIfAborted();

            if (done) {
                return true;
            }

            received += value.byteLength;

            if (received > maxBytes) {
                return false;
            }

            // eslint-disable-next-line no-await-in-loop -- chunks are read and written in order
            await handle.writeFile(value);
        }
    } finally {
        signal.removeEventListener("abort", onAbort);
        await cancel();
        await handle.close();
    }
};

export const createFileCopier = (dependencies: FileCopierDependencies) => {
    const { deadlineMs = COPY_DEADLINE_MS, directory, log, maxBytes = MAX_COPIED_FILE_BYTES, platform } = dependencies;
    let running: AbortController | undefined;
    /** The folder of the file the clipboard names. */
    let onClipboard: string | undefined;

    const remove = async (folder: string): Promise<void> => {
        try {
            await rm(folder, { force: true, recursive: true });
        } catch {
            log("could not remove a copied file");
        }
    };

    const copy = async (url: URL, name: unknown, controller: AbortController): Promise<CopyFileResult> => {
        const { signal } = controller;
        let folder: string | undefined;

        try {
            const response = await dependencies.fetch(url.href, { credentials: "omit", redirect: "error", signal });

            if (!response.ok || response.body === null || Number(response.headers.get("content-length")) > maxBytes) {
                await response.body?.cancel();

                if (!response.ok || response.body === null) {
                    throw new Error(`the server answered ${String(response.status)}`);
                }

                return "too-large";
            }

            await mkdir(directory, { mode: 0o700, recursive: true });
            // One folder for each copy, so the file keeps its own name.
            folder = await mkdtemp(path.join(directory, "copy-"));

            const file = path.join(folder, safeFileName(name, response.headers.get("content-type")));

            if (!await writeBody(response.body, file, maxBytes, signal)) {
                return "too-large";
            }

            await dependencies.markDownloaded(file);
            signal.throwIfAborted();
            await dependencies.writeClipboard(clipboardFilePayload(platform, pathToFileURL(file).href));

            const previous = onClipboard;

            onClipboard = folder;
            folder = undefined;

            if (previous !== undefined) {
                await remove(previous);
            }

            return "copied";
        } catch (error) {
            if (signal.reason === SUPERSEDED) {
                return "superseded";
            }

            // Never the URL: a signed one is the file's key.
            log(`could not copy a file: ${error instanceof Error ? error.message.replaceAll(url.href, "<url>") : "unknown reason"}`);

            return "failed";
        } finally {
            if (folder !== undefined) {
                await remove(folder);
            }
        }
    };

    return {
        /** Synchronous, for the quit. */
        clear: (): void => {
            try {
                rmSync(directory, { force: true, recursive: true });
            } catch {
                log("could not remove the copied files");
            }
        },
        /** One copy at a time: a newer one ends the download of the one before it, so the last click wins. */
        copy: async (request: unknown): Promise<CopyFileResult> => {
            const { name, url: raw } = (request ?? {}) as { name?: unknown; url?: unknown };
            const url = copyableFileUrl(dependencies.origins(), raw);

            if (url === undefined) {
                log("refused to copy a file that is not the app's");

                return "failed";
            }

            running?.abort(SUPERSEDED);

            const controller = new AbortController();
            const deadline = setTimeout(() => controller.abort(new Error("the download took too long")), deadlineMs);

            running = controller;

            try {
                return await copy(url, name, controller);
            } finally {
                clearTimeout(deadline);
            }
        },
    };
};

/** The `neore:copy-file` handler. An untrusted sender is refused before the payload is looked at. */
export const createCopyFileHandler
    = <Event extends CopyFileSender>(dependencies: { copy: (request: unknown) => Promise<CopyFileResult>; isTrusted: (event: Event) => boolean }) =>
        async (event: Event, request: unknown): Promise<CopyFileResult> => {
            if (!dependencies.isTrusted(event)) {
                throw new Error("copy-file: untrusted sender");
            }

            return await dependencies.copy(request);
        };

export interface DownloadMarkDependencies {
    now: () => number;
    platform: NodeJS.Platform;
    run: (program: string, programArguments: string[]) => Promise<unknown>;
    writeFile: (file: string, contents: string) => Promise<void>;
}

/**
 * Marks `file` as downloaded, so Windows' and macOS's checks on a program from the internet still apply to the pasted copy.
 * Linux has no such mark.
 */
export const markAsDownloaded = async (file: string, { now, platform, run, writeFile }: DownloadMarkDependencies): Promise<void> => {
    if (platform === "win32") {
        await writeFile(`${file}:Zone.Identifier`, "[ZoneTransfer]\r\nZoneId=3\r\n");
    } else if (platform === "darwin") {
        await run("/usr/bin/xattr", ["-w", "com.apple.quarantine", `0081;${Math.floor(now() / 1000).toString(16)};Neore;`, file]);
    }
};
