import ownValue from "@/lib/own-value";

/**
 * What the Files tab and its viewer know about a coding thread's folder, as plain values: the states it can be in, and closed readers for
 * the answers of the computer (`device-core/src/folder_view.rs`). Nothing here touches a store, a URL or storage; a name, a path or a byte
 * lives only in the component state that holds it.
 */

/** Why the folder cannot be shown right now. Each is worded by the page; none carries a name, id or path. */
export type FilesBlock = "declined" | "ended" | "not_desktop" | "off" | "offline" | "outdated" | "rate_limited" | "refused" | "starting";

/** The reasons `issueTicket` gives for no ticket (`backend/lunora/acp/files.ts`). */
export type TicketRefusal = "ended" | "outdated" | "starting" | "switched_off" | "unpaired";

export const blockOfTicketReason = (reason: TicketRefusal): FilesBlock => {
    switch (reason) {
        case "ended": {
            return "ended";
        }
        case "outdated": {
            return "outdated";
        }
        case "starting": {
            return "starting";
        }
        case "switched_off": {
            return "off";
        }
        default: {
            return "refused";
        }
    }
};

/**
 * The answer of the desktop shell to a refused request, read by the fixed phrases of its own words (`apps/desktop/src/host-files`,
 * `device-core/src/engine/folder_files.rs`). An IPC rejection arrives wrapped in a longer message, so each is matched as a part; anything
 * else is "refused". The message itself is never shown.
 */
const PHRASES: ReadonlyArray<readonly [string, FilesBlock]> = [
    ["you declined showing files", "declined"],
    ["too many requests", "rate_limited"],
    ["switched off", "off"],
    ["not open on this computer", "ended"],
];

export const blockOfError = (error: unknown): FilesBlock => {
    const message = error instanceof Error ? error.message : "";

    return PHRASES.find(([phrase]) => message.includes(phrase))?.[1] ?? "refused";
};

export type ViewReason = "hard_linked" | "not_found" | "path" | "secret" | "too_large" | "unreadable";

const VIEW_REASONS: ReadonlySet<string> = new Set<ViewReason>(["hard_linked", "not_found", "path", "secret", "too_large", "unreadable"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const reasonOf = (value: unknown): ViewReason => (typeof value === "string" && VIEW_REASONS.has(value) ? (value as ViewReason) : "unreadable");

export interface FolderEntry {
    /** Listed but never opened: the name is on the list of credential files. */
    hidden: boolean;
    kind: "dir" | "file" | "link" | "other";
    name: string;
    size: number;
}

export interface FolderPage {
    entries: FolderEntry[];
    /** Pass back as `after` for the next page. */
    next?: string;
    truncated: boolean;
}

export type ListAnswer = { page: FolderPage; refused?: undefined } | { page?: undefined; refused: ViewReason };

const ENTRY_KINDS: ReadonlySet<string> = new Set(["dir", "file", "link", "other"]);

export const readList = (meta: unknown): ListAnswer => {
    if (!isRecord(meta)) {
        return { refused: "unreadable" };
    }

    if (meta["kind"] === "refused") {
        return { refused: reasonOf(meta["reason"]) };
    }

    if (!Array.isArray(meta["entries"])) {
        return { refused: "unreadable" };
    }

    const entries = meta["entries"].flatMap((row: unknown): FolderEntry[] => {
        if (!isRecord(row) || typeof row["name"] !== "string" || typeof row["kind"] !== "string" || !ENTRY_KINDS.has(row["kind"])) {
            return [];
        }

        return [
            {
                hidden: row["hidden"] !== null && row["hidden"] !== undefined,
                kind: row["kind"] as FolderEntry["kind"],
                name: row["name"],
                size: typeof row["size"] === "number" ? row["size"] : 0,
            },
        ];
    });

    return {
        page: { entries, ...(typeof meta["next"] === "string" && { next: meta["next"] }), truncated: meta["truncated"] === true },
    };
};

export type SearchAnswer = { paths: string[]; refused?: undefined; truncated: boolean } | { paths?: undefined; refused: ViewReason; truncated?: undefined };

export const readSearch = (meta: unknown): SearchAnswer => {
    if (!isRecord(meta)) {
        return { refused: "unreadable" };
    }

    if (meta["kind"] === "refused") {
        return { refused: reasonOf(meta["reason"]) };
    }

    if (!Array.isArray(meta["paths"])) {
        return { refused: "unreadable" };
    }

    return { paths: meta["paths"].filter((path): path is string => typeof path === "string"), truncated: meta["truncated"] === true };
};

/** The image types the core types by their bytes (`media.rs`): the answer's own word picks the `Blob` type, nothing else does. */
const IMAGE_MIMES: ReadonlySet<string> = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);

export type FileView =
    | { bytes: Uint8Array; kind: "image"; mime: string; size: number }
    | { bytes: Uint8Array; kind: "pdf"; size: number }
    | { kind: "binary"; size: number }
    | { kind: "refused"; reason: ViewReason; size: number }
    | { kind: "text"; size: number; text: string; truncated: boolean };

const sizeOf = (meta: Record<string, unknown>): number => (typeof meta["size"] === "number" ? meta["size"] : 0);

/** One read, from the answer's description and its bytes. A reply that does not fit what it says is a file that cannot be shown. */
export const readView = (meta: unknown, bytes: Uint8Array | undefined): FileView => {
    if (!isRecord(meta)) {
        return { kind: "refused", reason: "unreadable", size: 0 };
    }

    const size = sizeOf(meta);

    switch (meta["kind"]) {
        case "binary": {
            return { kind: "binary", size };
        }
        case "image": {
            return bytes !== undefined && typeof meta["mime"] === "string" && IMAGE_MIMES.has(meta["mime"])
                ? { bytes, kind: "image", mime: meta["mime"], size }
                : { kind: "binary", size };
        }
        case "pdf": {
            return bytes === undefined ? { kind: "binary", size } : { bytes, kind: "pdf", size };
        }
        case "text": {
            // A text file cut at the cap may end inside a character: the tail is replaced, not refused.
            return { kind: "text", size, text: new TextDecoder("utf-8").decode(bytes ?? new Uint8Array()), truncated: meta["truncated"] === true };
        }
        default: {
            return { kind: "refused", reason: reasonOf(meta["reason"]), size };
        }
    }
};

export type SaveAnswer = { bytes: Uint8Array; refused?: undefined } | { bytes?: undefined; refused: ViewReason };

/** A whole file for a copy, or why there is none. A reply that does not fit what it says saves nothing: never a part of the file. */
export const readSave = (meta: unknown, bytes: Uint8Array | undefined): SaveAnswer => {
    if (!isRecord(meta) || meta["kind"] !== "whole") {
        return { refused: isRecord(meta) ? reasonOf(meta["reason"]) : "unreadable" };
    }

    const whole = bytes ?? new Uint8Array();

    return whole.length === sizeOf(meta) ? { bytes: whole } : { refused: "unreadable" };
};

/** A folder's own name for an entry: `dir` plus `name`, with forward slashes, as the core takes a relative path. */
export const joinRel = (directory: string, name: string): string => (directory === "" ? name : `${directory}/${name}`);

export const baseName = (rel: string): string => rel.slice(rel.lastIndexOf("/") + 1);

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, string>> = {
    c: "c",
    cc: "cpp",
    cpp: "cpp",
    css: "css",
    h: "c",
    hpp: "cpp",
    htm: "html",
    html: "html",
    java: "java",
    js: "javascript",
    json: "json",
    jsx: "jsx",
    md: "markdown",
    mjs: "javascript",
    py: "python",
    rs: "rust",
    sql: "sql",
    ts: "typescript",
    tsx: "tsx",
    xml: "xml",
    yaml: "yaml",
    yml: "yaml",
};

/** The CodeMirror grammar for a file name, by its extension; `text` (no highlighting) for the rest. Highlighting only: nothing is run. */
export const languageOf = (rel: string): string => {
    const name = baseName(rel);
    const dot = name.lastIndexOf(".");

    return dot <= 0 ? "text" : (ownValue(LANGUAGE_BY_EXTENSION, name.slice(dot + 1).toLowerCase()) ?? "text");
};
