/**
 * Opens the folder of a host thread in the file manager or an editor. The page names a computer, a folder id and a target
 * id; this module finds the path in the shell's OWN consents and re-checks it on disk. The page and the backend never hold or
 * send a path, a program or an argument (`apps/desktop/AGENTS.md`).
 *
 * Limit: the launch hands a PATH to the OS or the editor, so the check (realpath equals the consent's own path, and it is a
 * directory) is not a pinned handle. A local user who can already rewrite the folder's parent could swap the entry between
 * the check and the program reading it. The approval is also re-read right before the launch (`stillShared`), so one withdrawn
 * while the disk was being read does not open; a window already launched is not closed.
 */
import { realpath, stat } from "node:fs/promises";
import path from "node:path";

import { withoutVerbatimPrefix } from "./acp/folder-files.js";
import type { OpenEnvironment, OpenSpawner, OpenTarget } from "./open-targets.js";
import { FILES_TARGET, isTargetId, launchEditor, listTargets, rememberTarget } from "./open-targets.js";

/** What the shell knows of a folder the user shared with an agent. Only these two fields are read. */
export interface FolderConsent {
    folderId: string;
    folderPath: string;
}

/** Why a folder was not resolved. Fixed codes: never an OS message, which can carry the path. */
export type FolderRefusal = "folder-gone" | "foreign-device" | "invalid-id" | "invalid-path" | "no-consent";

/** The disk reads the resolver needs, injected so it is tested without one. */
export interface FolderIo {
    /** Whether the path is a directory; a missing path answers `false`. */
    isDirectory: (target: string) => Promise<boolean>;
    realpath: (target: string) => Promise<string>;
}

export const nodeFolderIo: FolderIo = {
    isDirectory: async (target) => {
        try {
            const info = await stat(target);

            return info.isDirectory();
        } catch {
            return false;
        }
    },
    realpath: async (target) => await realpath(target),
};

const FOLDER_ID = /^[0-9a-f]{16}$/u;

/** The approval for a folder id: the one place a request's id is matched with a consent. */
const consentFor = (consents: ReadonlyArray<FolderConsent>, folderId: string): FolderConsent | undefined => consents.find((candidate) => candidate.folderId === folderId);

const pathModule = (platform: NodeJS.Platform): typeof path.posix => (platform === "win32" ? path.win32 : path.posix);

/** A path compares equal when it is the same place; Windows paths ignore case. */
const samePlace = (left: string, right: string, platform: NodeJS.Platform): boolean => {
    const { normalize } = pathModule(platform);
    const normalise = (value: string): string => {
        const full = normalize(value);
        let end = full.length;

        // A trailing separator is not a different folder; a bare root keeps its one. A backslash is a separator on Windows only: on
        // POSIX it is part of a folder's name, so `/work/repo\\` and `/work/repo` are two folders.
        while (end > 1 && (full[end - 1] === "/" || (platform === "win32" && full[end - 1] === "\\"))) {
            end -= 1;
        }

        const base = full.slice(0, end);

        return platform === "win32" ? base.toLowerCase() : base;
    };

    return normalise(left) === normalise(right);
};

/**
 * Steps 2 to 5 of the design: a well-formed id, this computer, a consent of the shell's own, and a folder that is still that
 * folder. The path returned is the consent's, never one from the page.
 */
export const resolveFolder = async (request: {
    consents: ReadonlyArray<FolderConsent>;
    deviceId: string;
    folderId: string;
    io: FolderIo;
    ownDeviceId: string | null;
    platform?: NodeJS.Platform;
}): Promise<{ path: string } | { refusal: FolderRefusal }> => {
    const { consents, deviceId, folderId, io, ownDeviceId, platform = process.platform } = request;

    if (!FOLDER_ID.test(folderId)) {
        return { refusal: "invalid-id" };
    }

    // The shell cannot open a folder on another machine: only this computer's own id passes.
    if (ownDeviceId === null || deviceId !== ownDeviceId) {
        return { refusal: "foreign-device" };
    }

    const consent = consentFor(consents, folderId);

    if (consent === undefined) {
        return { refusal: "no-consent" };
    }

    const folder = withoutVerbatimPrefix(consent.folderPath);

    // Consent paths are absolute. A relative one, or one a launcher could read as an option, is never opened.
    if (!pathModule(platform).isAbsolute(folder) || folder.startsWith("-")) {
        return { refusal: "invalid-path" };
    }

    try {
        const real = await io.realpath(folder);

        // A folder swapped for a link to somewhere else, or moved, is not the folder the user shared.
        if (!samePlace(real, folder, platform) || !(await io.isDirectory(real))) {
            return { refusal: "folder-gone" };
        }

        return { path: real };
    } catch {
        return { refusal: "folder-gone" };
    }
};

/** What the page learns: a closed set of codes it turns into its own sentences. */
export type OpenFolderReason = "editor-missing" | "failed" | "folder-gone";

export type OpenFolderResult = { ok: true } | { ok: false; reason: OpenFolderReason };

/** The computer's folders as the shell knows them; absent until the device core has loaded. */
export interface LocalFolders {
    consents: () => ReadonlyArray<FolderConsent>;
    ownDeviceId: () => string | null;
}

/** One call per window in this many milliseconds: a loop on a hostile page cannot pop windows. */
export const OPEN_THROTTLE_MS = 2000;

interface OpenSender {
    sender: { id: number };
    senderFrame?: { url: string } | null;
}

export interface OpenFolderDependencies<Event extends OpenSender> {
    env: OpenEnvironment;
    /** The folders of this computer; `undefined` while the core is not loaded. */
    folders: () => LocalFolders | undefined;
    io: FolderIo;
    isTrusted: (event: Event) => boolean;
    /** Only fixed text and an editor id reach it. */
    log: (message: string) => void;
    now: () => number;
    /** The OS file manager: Electron's `shell.openPath`, which answers an error text, or an empty string on success. */
    openPath: (folder: string) => Promise<string>;
    /** Where the last pick is kept: a file in the app's data folder. */
    pickFile: string;
    spawner: OpenSpawner;
}

/** Whether the file manager opened the folder. Its answer is an error text, which can carry the path: only the fact is used. */
const openedByFileManager = async (openPath: (folder: string) => Promise<string>, folder: string): Promise<boolean> => {
    try {
        return (await openPath(folder)) === "";
    } catch {
        return false;
    }
};

const isText = (value: unknown): value is string => typeof value === "string";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The three ids of a request, or `undefined` for anything else: IPC input is untrusted, and a target must be an id of the shell's own table. */
const readRequest = (payload: unknown): { deviceId: string; folderId: string; target: string } | undefined => {
    if (!isRecord(payload)) {
        return undefined;
    }

    const { deviceId, folderId, target } = payload;

    return isText(deviceId) && isText(folderId) && isText(target) && isTargetId(target) ? { deviceId, folderId, target } : undefined;
};

/** The two IPC handlers of the feature. Each refuses an untrusted sender before it looks at the payload. */
export const createOpenFolderHandlers = <Event extends OpenSender>(dependencies: OpenFolderDependencies<Event>) => {
    const lastCall = new Map<number, number>();

    /** True when this window already used its slot. Counted before any lookup, so a refused call spends it too. */
    const throttled = (windowId: number): boolean => {
        const now = dependencies.now();

        for (const [id, at] of lastCall) {
            if (now - at >= OPEN_THROTTLE_MS) {
                lastCall.delete(id);
            }
        }

        if (lastCall.has(windowId)) {
            return true;
        }

        lastCall.set(windowId, now);

        return false;
    };

    const ownTargets = async (folders: LocalFolders | undefined, deviceId: unknown): Promise<OpenTarget[]> => {
        if (folders === undefined || typeof deviceId !== "string" || deviceId !== folders.ownDeviceId()) {
            return [];
        }

        return await listTargets(dependencies.env, dependencies.pickFile);
    };

    const list = async (event: Event, payload: unknown): Promise<OpenTarget[]> => {
        if (!dependencies.isTrusted(event)) {
            throw new Error("list-open-targets: untrusted sender");
        }

        return await ownTargets(dependencies.folders(), isRecord(payload) ? payload.deviceId : undefined);
    };

    /** The approval is still there now, after the disk reads: the user may have withdrawn it while they ran. */
    const stillShared = (request: { deviceId: string; folderId: string }): boolean => {
        const current = dependencies.folders();

        return current !== undefined && current.ownDeviceId() === request.deviceId && consentFor(current.consents(), request.folderId) !== undefined;
    };

    const open = async (event: Event, payload: unknown): Promise<OpenFolderResult> => {
        if (!dependencies.isTrusted(event)) {
            throw new Error("open-folder: untrusted sender");
        }

        if (throttled(event.sender.id)) {
            return { ok: false, reason: "failed" };
        }

        const folders = dependencies.folders();

        const request = readRequest(payload);

        if (folders === undefined || request === undefined) {
            return { ok: false, reason: "failed" };
        }

        const resolved = await resolveFolder({
            consents: folders.consents(),
            deviceId: request.deviceId,
            folderId: request.folderId,
            io: dependencies.io,
            ownDeviceId: folders.ownDeviceId(),
            platform: dependencies.env.platform,
        });

        if ("refusal" in resolved) {
            dependencies.log(`open-folder: refused (${resolved.refusal})`);

            return { ok: false, reason: resolved.refusal === "folder-gone" ? "folder-gone" : "failed" };
        }

        if (!stillShared(request)) {
            dependencies.log("open-folder: refused (approval withdrawn)");

            return { ok: false, reason: "failed" };
        }

        if (request.target === FILES_TARGET) {
            // A non-empty answer is an error text that can carry the path: it is dropped, only the fact is reported.
            if ((await openedByFileManager(dependencies.openPath, resolved.path)) === false) {
                dependencies.log("open-folder: the file manager did not open it");

                return { ok: false, reason: "failed" };
            }

            rememberTarget(dependencies.pickFile, FILES_TARGET);

            return { ok: true };
        }

        const launched = await launchEditor({ editorId: request.target, env: dependencies.env, folder: resolved.path, spawner: dependencies.spawner });

        if (launched !== "ok") {
            dependencies.log(`open-folder: ${request.target} ${launched}`);

            return { ok: false, reason: launched === "missing" ? "editor-missing" : "failed" };
        }

        rememberTarget(dependencies.pickFile, request.target);

        return { ok: true };
    };

    return { list, open };
};
