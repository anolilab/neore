/**
 * What a host turn changed, as the reply stores it and the UI reads it (acp-agent-host.md §4.9). It rides
 * on the reply row's `providerMetadata.neore.hostChanges`: a new content part would reach model conversion on a
 * fork, and the row is saved once, when the turn ends, so the patch is frozen there.
 */

export interface HostChanges {
    /** `recorded`: the file's hunks in `patch` are the computer's recorded states', not what the agent reported. */
    files: { added: number; path: string; recorded?: true; removed: number }[];
    /** The unified diff; absent when the host sent none, `tooLarge` when it did not fit. */
    patch?: string | { tooLarge: true };
}

const DRIVE_PATH = /^[A-Za-z]:/u;
// eslint-disable-next-line no-control-regex -- A control character in a path could forge a line of the patch
const CONTROL_CHARACTER = /[\u{0}-\u{1F}]/u;
const SEPARATOR = /[/\\]/u;

/** The changes as a message shows them. A read that leaves patches out names the row that holds one: `getAgentPatch` takes its id. */
export interface ShownHostChanges extends HostChanges {
    patchRowId?: string;
}

/** A path relative to the approved folder: not absolute, no `..`, no drive, no control characters. */
export const isFolderRelativePath = (path: string): boolean =>
    !path.startsWith("/") && !path.startsWith("\\") && !DRIVE_PATH.test(path) && !CONTROL_CHARACTER.test(path) && !path.split(SEPARATOR).includes("..");

/** The summary a row carries, or undefined. The column is opaque JSON, so the shape is checked on the way out too. */
export const readHostChanges = (providerMetadata: unknown): HostChanges | undefined => {
    const stored = (providerMetadata as { neore?: { hostChanges?: unknown } } | null | undefined)?.neore?.hostChanges as Partial<HostChanges> | undefined;

    if (!stored || !Array.isArray(stored.files) || stored.files.length === 0 || !stored.files.every(isStoredFile) || !isStoredPatch(stored.patch)) {
        return undefined;
    }

    // Built field by field: a procedure's output refuses a key its validator does not name.
    const files = stored.files.map(({ added, path, recorded, removed }) => {
        return { added, path, ...(recorded === true && { recorded }), removed };
    });

    return { files, ...(stored.patch !== undefined && { patch: stored.patch }) };
};

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isStoredFile = (file: unknown): file is HostChanges["files"][number] => {
    const entry = file as Partial<HostChanges["files"][number]> | null;

    return typeof entry === "object" && entry !== null && typeof entry.path === "string" && isCount(entry.added) && isCount(entry.removed);
};

const isStoredPatch = (patch: unknown): boolean =>
    patch === undefined || typeof patch === "string" || (typeof patch === "object" && patch !== null && (patch as { tooLarge?: unknown }).tooLarge === true);

/** The notes of a host reply that have a field of their own on the UI message: the parts of a message do not carry them. */
const REPLY_NOTE_KEYS: ReadonlyArray<string> = ["hostChanges", "hostCheck", "hostQuestions", "hostSteers"];

/** The row's metadata for the parts of a message: the summary and the questions have their own fields, so the patch and the answers are not copied onto every part. */
export const withoutHostChanges = <T>(providerMetadata: T): T => {
    const neore = (providerMetadata as { neore?: Record<string, unknown> } | null | undefined)?.neore;

    if (typeof neore !== "object" || neore === null || REPLY_NOTE_KEYS.every((key) => !(key in neore))) {
        return providerMetadata;
    }

    const rest = Object.fromEntries(Object.entries(neore).filter(([key]) => !REPLY_NOTE_KEYS.includes(key)));

    return { ...providerMetadata, neore: rest };
};
