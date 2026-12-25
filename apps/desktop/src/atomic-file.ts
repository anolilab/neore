/**
 * The one way this app replaces a state file: a temporary file beside it, written and fsynced, renamed over it, and the folder fsynced so the
 * rename itself survives a power cut. A rename alone can reach the disk before the new file's bytes do, and the file is then empty after the
 * restart (the checkpoint index, the receipt log). Windows cannot open a folder to sync it and does not need to.
 */
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";

/** What the async write uses of the file system: a test passes its own to see the order of the calls. */
export interface AtomicFs {
    open: (file: string, flags: string, mode?: number) => Promise<Pick<FileHandle, "close" | "sync" | "writeFile">>;
    rename: (from: string, to: string) => Promise<void>;
    rm: (file: string, options: { force: boolean }) => Promise<void>;
}

/** The same for {@link writeFileAtomicSync}. */
export interface AtomicSyncFs {
    closeSync: (fd: number) => void;
    fsyncSync: (fd: number) => void;
    openSync: (file: string, flags: string, mode?: number) => number;
    renameSync: (from: string, to: string) => void;
    rmSync: (file: string, options: { force: boolean }) => void;
    writeFileSync: (fd: number, content: string | Uint8Array) => void;
}

export interface AtomicOptions {
    /** The file's mode when it is made; the system's default when absent. */
    mode?: number;
    /** `process.platform` by default. */
    platform?: NodeJS.Platform;
}

/** The new file is in place, and only making its folder durable failed: the file holds the new content. */
export class ReplacedNotSyncedError extends Error {
    public constructor(cause: unknown) {
        super("the file was replaced but its folder could not be synced", { cause });
        this.name = "ReplacedNotSyncedError";
    }
}

const realFs: AtomicFs = { open: async (file, flags, mode) => await open(file, flags, mode), rename, rm };
const realSyncFs: AtomicSyncFs = { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync };

/** Folders some file systems will not open or sync: a quirk of the volume, not a lost write. */
const FOLDER_SYNC_UNSUPPORTED = new Set(["EBADF", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"]);

/** A name of its own per write, so two writes of one file at once never share a temporary one. */
const temporaryOf = (file: string): string => `${file}.${randomUUID()}.tmp`;

const unsupported = (error: unknown): boolean => FOLDER_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "");

/** Replaces `file` with `content`, whole or not at all. The folder must exist. Throws {@link ReplacedNotSyncedError} when only the last step failed. */
export const writeFileAtomic = async (file: string, content: string | Uint8Array, options: AtomicOptions = {}, fs: AtomicFs = realFs): Promise<void> => {
    const temporary = temporaryOf(file);
    const handle = await fs.open(temporary, "w", options.mode);

    try {
        try {
            await handle.writeFile(content);
            // On disk, not in the page cache: the rename must not be able to land before the bytes do.
            await handle.sync();
        } finally {
            await handle.close();
        }

        await fs.rename(temporary, file);
    } catch (error) {
        try {
            await fs.rm(temporary, { force: true });
        } catch {
            // The leftover is a temporary file; the error that matters is the write's.
        }

        throw error;
    }

    if ((options.platform ?? process.platform) === "win32") {
        return;
    }

    try {
        const directory = await fs.open(path.dirname(file), "r");

        try {
            await directory.sync();
        } finally {
            await directory.close();
        }
    } catch (error) {
        if (!unsupported(error)) {
            throw new ReplacedNotSyncedError(error);
        }
    }
};

/** As {@link writeFileAtomic}, for the places that write on a timer or at quit, where nothing can be awaited. */
export const writeFileAtomicSync = (file: string, content: string | Uint8Array, options: AtomicOptions = {}, fs: AtomicSyncFs = realSyncFs): void => {
    const temporary = temporaryOf(file);
    const fd = fs.openSync(temporary, "w", options.mode);

    try {
        try {
            fs.writeFileSync(fd, content);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }

        fs.renameSync(temporary, file);
    } catch (error) {
        try {
            fs.rmSync(temporary, { force: true });
        } catch {
            // The leftover is a temporary file; the error that matters is the write's.
        }

        throw error;
    }

    if ((options.platform ?? process.platform) === "win32") {
        return;
    }

    try {
        const directory = fs.openSync(path.dirname(file), "r");

        try {
            fs.fsyncSync(directory);
        } finally {
            fs.closeSync(directory);
        }
    } catch (error) {
        if (!unsupported(error)) {
            throw new ReplacedNotSyncedError(error);
        }
    }
};
